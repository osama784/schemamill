import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diff, plan } from '@schemamill/core';
import type { Diagnostic, Model, Policy, Sequence } from '@schemamill/core';

import {
  describeStatement,
  extractCollationText,
  policyFromStatement,
  readAlterPolicyDefinition,
  readCreateExtensionOptions,
  relOptionSpelling,
  relOptionValueText,
  storeComment,
  translateAlterTableCommand,
} from './import.ts';
import { ddlImporter, importDump, renderSql } from './index.ts';
import { parseDump, type ParsedStatement } from './parse.ts';

/** Kind, code, and object of a diagnostic, with `object` omitted for errors. */
const summarize = (diagnostic: Diagnostic) =>
  diagnostic.kind === 'error'
    ? { kind: diagnostic.kind, code: diagnostic.code }
    : { kind: diagnostic.kind, code: diagnostic.code, object: diagnostic.object };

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

/**
 * Tests for the dump importer. The fixture is a fabricated pg_dump-shaped dump (no real client
 * data): meta-commands, settings, two schemas, quoted and multibyte identifiers, a spread of
 * types, inline and `ALTER TABLE` primary keys, foreign keys with and without stated actions,
 * constructs that must be skipped or flagged, a broken statement, and a COPY block.
 */

const DUMP = [
  '--',
  '-- PostgreSQL database dump',
  '--',
  '',
  String.raw`\restrict XyZ123`,
  '',
  `SET statement_timeout = 0;`,
  `SET client_encoding = 'UTF8';`,
  '',
  `CREATE SCHEMA app;`,
  '',
  `CREATE SEQUENCE public.users_id_seq`,
  `    START WITH 1`,
  `    INCREMENT BY 1`,
  `    NO MINVALUE`,
  `    NO MAXVALUE`,
  `    CACHE 1;`,
  '',
  `CREATE TABLE public.users (`,
  `    id bigint NOT NULL,`,
  `    email character varying(12) NOT NULL UNIQUE,`,
  `    display_name text COLLATE "C",`,
  `    age numeric(12, 2),`,
  `    score double precision DEFAULT 0.0,`,
  `    active boolean DEFAULT true NOT NULL,`,
  `    joined_at timestamp(3) with time zone DEFAULT now(),`,
  `    tags text[] DEFAULT ARRAY[]::text[],`,
  `    note text DEFAULT ('x' || 'y')::text,`,
  `    int_like int,`,
  `    integer_like integer,`,
  `    "Mixed Case" boolean DEFAULT false,`,
  `    counter bigint GENERATED ALWAYS AS IDENTITY,`,
  `    CONSTRAINT users_pkey PRIMARY KEY (id),`,
  `    CONSTRAINT users_age_check CHECK ((age >= 0))`,
  `);`,
  '',
  `CREATE TABLE app.orders (`,
  `    id bigint NOT NULL,`,
  `    user_id bigint NOT NULL,`,
  `    parent_id bigint,`,
  `    total numeric(12, 2) DEFAULT 0`,
  `);`,
  '',
  `CREATE TABLE app."Tábla" (`,
  `    "café" text DEFAULT 'naïve; value'`,
  `);`,
  '',
  `ALTER TABLE ONLY app.orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id);`,
  '',
  `ALTER TABLE ONLY app.orders ADD CONSTRAINT orders_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES app.orders(id) DEFERRABLE INITIALLY DEFERRED NOT VALID;`,
  '',
  `ALTER TABLE ONLY app.orders ADD CONSTRAINT orders_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;`,
  '',
  `ALTER TABLE public.users OWNER TO app;`,
  '',
  `ALTER TABLE public.users ALTER COLUMN display_name SET DEFAULT 'anon';`,
  '',
  `ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);`,
  '',
  `CREATE INDEX idx_users_email ON public.users USING btree (email);`,
  '',
  `COMMENT ON TABLE public.users IS 'people';`,
  '',
  `GRANT SELECT ON TABLE public.users TO app;`,
  '',
  `SELECT pg_catalog.set_config('search_path', '', false);`,
  '',
  `CREATE TABLE public.broken (id bigint UNSIGNED);`,
  '',
  `COPY public.users (id, email) FROM stdin;`,
  '1\talice@example.test',
  '2\tback\\slash',
  '\\.',
  '',
  String.raw`\unrestrict XyZ123`,
  '',
].join('\n');

const EXPECTED_MODEL: Model = {
  tables: [
    {
      schema: 'app',
      name: 'Tábla',
      columns: [{ name: 'café', type: 'text', notNull: false, default: "'naïve; value'" }],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
    },
    {
      schema: 'app',
      name: 'orders',
      columns: [
        { name: 'id', type: 'bigint', notNull: true },
        { name: 'user_id', type: 'bigint', notNull: true },
        { name: 'parent_id', type: 'bigint', notNull: false },
        { name: 'total', type: 'numeric(12,2)', notNull: false, default: '0' },
      ],
      foreignKeys: [
        {
          columns: ['parent_id'],
          referencedTable: { schema: 'app', name: 'orders' },
          referencedColumns: ['id'],
          deferrable: true,
          initiallyDeferred: true,
          enforcement: 'not-valid',
        },
        {
          columns: ['user_id'],
          referencedTable: { schema: 'public', name: 'users' },
          referencedColumns: ['id'],
          onDelete: 'CASCADE',
        },
      ],
      primaryKey: { columns: ['id'] },
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
    },
    {
      schema: 'public',
      name: 'users',
      columns: [
        {
          name: 'id',
          type: 'bigint',
          notNull: true,
          default: "nextval('public.users_id_seq'::regclass)",
        },
        { name: 'email', type: 'character varying(12)', notNull: true },
        {
          name: 'display_name',
          type: 'text',
          notNull: false,
          default: "'anon'",
          collation: '"C"',
        },
        { name: 'age', type: 'numeric(12,2)', notNull: false },
        { name: 'score', type: 'double precision', notNull: false, default: '0.0' },
        { name: 'active', type: 'boolean', notNull: true, default: 'true' },
        {
          name: 'joined_at',
          type: 'timestamp(3) with time zone',
          notNull: false,
          default: 'now()',
        },
        { name: 'tags', type: 'text[]', notNull: false, default: 'ARRAY[]::text[]' },
        { name: 'note', type: 'text', notNull: false, default: "('x' || 'y')::text" },
        { name: 'int_like', type: 'int', notNull: false },
        { name: 'integer_like', type: 'integer', notNull: false },
        { name: 'Mixed Case', type: 'boolean', notNull: false, default: 'false' },
        {
          name: 'counter',
          type: 'bigint',
          notNull: true,
          identity: {
            generated: 'always',
            increment: '1',
            minValue: '1',
            maxValue: '9223372036854775807',
            start: '1',
            cache: '1',
            cycle: false,
          },
        },
      ],
      foreignKeys: [],
      primaryKey: { columns: ['id'] },
      uniqueConstraints: [{ columns: ['email'] }],
      checkConstraints: [{ expression: '(age >= 0)' }],
      indexes: [{ name: 'idx_users_email', unique: false, columns: ['email'] }],
      policies: [],
      owner: 'app',
      privileges: [{ grantee: 'app', privileges: ['select'] }],
      comment: 'people',
    },
  ],
  sequences: [
    {
      schema: 'public',
      name: 'users_id_seq',
      dataType: 'bigint',
      increment: '1',
      minValue: '1',
      maxValue: '9223372036854775807',
      start: '1',
      cache: '1',
      cycle: false,
    },
  ],
  views: [],
  extensions: [],
};

const EXPECTED_DIAGNOSTICS = [
  { kind: 'skip', code: 'psql-meta-command', object: String.raw`\restrict` },
  { kind: 'skip', code: 'unsupported-statement', object: 'statement_timeout' },
  { kind: 'skip', code: 'unsupported-statement', object: 'client_encoding' },
  { kind: 'skip', code: 'unsupported-statement', object: 'app' },
  { kind: 'skip', code: 'unsupported-statement', object: 'SELECT' },
  { kind: 'error', code: 'parse-failure' },
  { kind: 'skip', code: 'copy-data', object: 'COPY public.users' },
  { kind: 'skip', code: 'psql-meta-command', object: String.raw`\unrestrict` },
] as const;

/**
 * The long-tail families in the order a dump emits them, captured from the #59 fact report:
 * every unmodeled statement is skipped with a family-named description, the dump-form extension
 * imports with its install schema, the plain view and materialized view import, and the two
 * `CREATE TABLE` attribute leftovers import partially and are flagged. The two plain
 * `CREATE TABLE`s (`app.t`, `app.rls`) are present for the statements that reference them and
 * produce nothing.
 */
const LONG_TAIL_DUMP = [
  `CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;`,
  '',
  `CREATE VIEW app.v AS SELECT 1;`,
  '',
  `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 WITH NO DATA;`,
  '',
  `CREATE TABLE app.ctas AS SELECT 1;`,
  '',
  `REFRESH MATERIALIZED VIEW app.mv;`,
  '',
  `CREATE TABLE app.t (id integer);`,
  '',
  `CREATE TRIGGER trg AFTER INSERT ON app.t FOR EACH ROW EXECUTE FUNCTION app.f();`,
  '',
  `CREATE FUNCTION app.f(a integer) RETURNS integer LANGUAGE sql AS $$SELECT a + 1$$;`,
  '',
  `CREATE PROCEDURE app.p() LANGUAGE sql AS $$ SELECT 1 $$;`,
  '',
  `CREATE RULE r AS ON INSERT TO app.t DO INSTEAD NOTHING;`,
  '',
  `CREATE POLICY pol ON app.t FOR SELECT USING ((id > 0));`,
  '',
  `ALTER POLICY pol ON app.t USING (false);`,
  '',
  `CREATE TABLE app.rls (id integer);`,
  '',
  `ALTER TABLE app.rls ENABLE ROW LEVEL SECURITY;`,
  '',
  `ALTER TABLE app.rls DISABLE ROW LEVEL SECURITY;`,
  '',
  `ALTER TABLE app.rls FORCE ROW LEVEL SECURITY;`,
  '',
  `ALTER TABLE app.rls NO FORCE ROW LEVEL SECURITY;`,
  '',
  `CREATE FOREIGN TABLE app.ft (id integer) SERVER s;`,
  '',
  `COMMENT ON MATERIALIZED VIEW app.mv IS 'x';`,
  '',
  `COMMENT ON FOREIGN TABLE app.ft IS 'x';`,
  '',
  `GRANT SELECT ON TABLE app.t TO app;`,
  '',
  `REVOKE SELECT ON TABLE app.t FROM app;`,
  '',
  `REVOKE ALL ON TABLE app.t FROM app;`,
  '',
  `CREATE TABLE app.like (LIKE app.t INCLUDING ALL);`,
  '',
  `CREATE TABLE app.child (b integer) INHERITS (app.parent);`,
].join('\n');

/** The complete diagnostic contract for `LONG_TAIL_DUMP`, in dump order. */
const LONG_TAIL_DIAGNOSTICS = [
  {
    kind: 'skip',
    code: 'unsupported-statement',
    object: 'app.ctas',
    message: 'skipped CREATE TABLE AS app.ctas',
  },
  {
    kind: 'skip',
    code: 'unsupported-statement',
    object: 'app.mv',
    message: 'skipped REFRESH MATERIALIZED VIEW app.mv',
  },
  {
    kind: 'skip',
    code: 'unsupported-statement',
    object: 'app.ft',
    message: 'skipped CREATE FOREIGN TABLE app.ft',
  },
  {
    kind: 'skip',
    code: 'unsupported-statement',
    object: 'app.ft',
    message: 'skipped COMMENT ON FOREIGN TABLE app.ft',
  },
  {
    kind: 'flag',
    code: 'unsupported-attribute',
    object: 'app.like',
    message: 'LIKE clause on app.like is not represented yet; the table is marked unsupported',
  },
  {
    kind: 'flag',
    code: 'unsupported-attribute',
    object: 'app.child',
    message: 'inheritance on app.child is not represented yet; the table is marked unsupported',
  },
] as const;

/** A diagnostic's pinned fields: kind, code, object, and message, with `position` stripped. */
const describeDiagnostic = (diagnostic: Diagnostic) => ({
  ...summarize(diagnostic),
  message: diagnostic.message,
});

test('imports a pg_dump-shaped dump into the canonical model', async () => {
  const { model } = await importDump(DUMP);

  assert.deepEqual(model, EXPECTED_MODEL);

  // `int` and `integer` stay distinct: the model keeps the written spelling.
  const users = model.tables.find((table) => table.name === 'users');
  assert.ok(users, 'the users table is imported');
  const intLike = users.columns.find((column) => column.name === 'int_like');
  const integerLike = users.columns.find((column) => column.name === 'integer_like');
  assert.equal(intLike?.type, 'int');
  assert.equal(integerLike?.type, 'integer');
  assert.notEqual(intLike?.type, integerLike?.type);

  // Sequence-backed defaults arrive via ALTER TABLE … SET DEFAULT (the pg_dump serial path).
  assert.equal(
    users.columns.find((column) => column.name === 'id')?.default,
    "nextval('public.users_id_seq'::regclass)",
  );
  assert.equal(users.columns.find((column) => column.name === 'display_name')?.default, "'anon'");

  // Source order is the column order; schema-qualified identity orders the tables.
  assert.deepEqual(
    users.columns.map((column) => column.name),
    [
      'id',
      'email',
      'display_name',
      'age',
      'score',
      'active',
      'joined_at',
      'tags',
      'note',
      'int_like',
      'integer_like',
      'Mixed Case',
      'counter',
    ],
  );
  assert.deepEqual(
    model.tables.map((table) => `${table.schema}.${table.name}`),
    ['app.Tábla', 'app.orders', 'public.users'],
  );

  // Multibyte identifiers survive as written.
  const multibyte = model.tables.find((table) => table.name === 'Tábla');
  assert.equal(multibyte?.columns[0]?.name, 'café');

  // Foreign key order is total: columns first, then the target, then the name.
  const orders = model.tables.find((table) => table.name === 'orders');
  assert.ok(orders, 'the orders table is imported');
  assert.deepEqual(
    orders.foreignKeys.map((foreignKey) => foreignKey.columns[0]),
    ['parent_id', 'user_id'],
  );

  // Actions are stored only when the source states a non-default one; the modeled attributes
  // (`DEFERRABLE INITIALLY DEFERRED NOT VALID`) are read rather than flagged.
  const [parentForeignKey, userForeignKey] = orders.foreignKeys;
  assert.ok(parentForeignKey && userForeignKey, 'both foreign keys are imported');
  assert.equal('onDelete' in parentForeignKey, false);
  assert.equal('onUpdate' in parentForeignKey, false);
  assert.equal(parentForeignKey.deferrable, true);
  assert.equal(parentForeignKey.initiallyDeferred, true);
  assert.equal(parentForeignKey.enforcement, 'not-valid');
  assert.equal(userForeignKey.onDelete, 'CASCADE');
  assert.equal('onUpdate' in userForeignKey, false);
});

test('reports skips, flags, and failures in dump order', async () => {
  const { diagnostics } = await importDump(DUMP);

  assert.deepEqual(diagnostics.map(summarize), EXPECTED_DIAGNOSTICS);

  const offsets: number[] = [];
  for (const diagnostic of diagnostics) {
    assert.ok(diagnostic.position !== undefined, 'every diagnostic carries a position');
    offsets.push(diagnostic.position.offset);
  }
  assert.deepEqual(
    offsets,
    [...offsets].sort((left, right) => left - right),
  );

  const byMessage = (fragment: string) =>
    diagnostics.find((diagnostic) => diagnostic.message.includes(fragment));

  assert.match(byMessage('consumed 2 data lines')?.message ?? '', /terminating/);
  assert.equal(
    byMessage('AT_ChangeOwner'),
    undefined,
    'ALTER TABLE OWNER TO attaches instead of being skipped',
  );
  assert.equal(
    byMessage('AT_ColumnDefault'),
    undefined,
    'SET DEFAULT attaches instead of being skipped',
  );
  assert.equal(
    byMessage('COMMENT ON TABLE public.users'),
    undefined,
    'COMMENT attaches instead of being skipped',
  );
  const failure = diagnostics.find((diagnostic) => diagnostic.code === 'parse-failure');
  assert.match(failure?.message ?? '', /syntax error at or near "UNSIGNED"/);
  // Failures point at the parser's error cursor when it has one.
  assert.deepEqual(failure?.position, {
    offset: DUMP.indexOf('UNSIGNED'),
    line: 68,
    column: 39,
  });
});

test('names every long-tail family in dump order', async () => {
  const { model, diagnostics } = await importDump(LONG_TAIL_DUMP);

  assert.deepEqual(diagnostics.map(describeDiagnostic), LONG_TAIL_DIAGNOSTICS);

  // The dump-form extension imports with its install schema; it is no longer a skip.
  assert.deepEqual(model.extensions, [{ name: 'pgcrypto', schema: 'public' }]);

  // The materialized view's comment lands on the modeled view; the foreign table's stays skipped.
  const materializedView = model.views.find((view) => view.name === 'mv');
  assert.equal(materializedView?.comment, 'x');

  // CREATE POLICY and the following ALTER POLICY are imported, not skipped: the ALTER replaces
  // only USING, so the policy keeps its name, command, permissive and roles. The final
  // ENABLE/DISABLE and FORCE/NO FORCE pairs leave both RLS flags false, so the object is absent.
  const policyTable = model.tables.find((table) => table.name === 't');
  assert.deepEqual(policyTable?.policies, [
    {
      name: 'pol',
      command: 'select',
      permissive: true,
      roles: [],
      using: 'false',
    },
  ]);
  const rlsTable = model.tables.find((table) => table.name === 'rls');
  assert.ok(rlsTable, 'the rls table is imported');
  assert.equal('rowLevelSecurity' in rlsTable, false);
  assert.deepEqual(rlsTable.policies, []);

  // Functions, procedures, triggers, and DO INSTEAD NOTHING rules now import instead of skipping.
  assert.deepEqual(
    (model.routines ?? []).map((routine) => `${routine.kind} ${routine.schema}.${routine.name}`),
    ['function app.f', 'procedure app.p'],
  );
  assert.deepEqual(
    (model.triggers ?? []).map((trigger) => ({
      identity: `${trigger.table.schema}.${trigger.table.name}.${trigger.name}`,
      timing: trigger.timing,
      events: trigger.events,
      level: trigger.level,
      function: trigger.function,
    })),
    [
      {
        identity: 'app.t.trg',
        timing: 'after',
        events: ['insert'],
        level: 'row',
        function: { schema: 'app', name: 'f' },
      },
    ],
  );
  assert.deepEqual(
    (model.rules ?? []).map((rule) => ({
      identity: `${rule.table.schema}.${rule.table.name}.${rule.name}`,
      event: rule.event,
    })),
    [{ identity: 'app.t.r', event: 'insert' }],
  );
});

test('marks LIKE and INHERITS tables as unsupported forms with exact diagnostics', async () => {
  const { model, diagnostics } = await importDump(LONG_TAIL_DUMP);

  const at = (needle: string) => {
    const offset = LONG_TAIL_DUMP.indexOf(needle);
    return { offset, line: LONG_TAIL_DUMP.slice(0, offset).split('\n').length, column: 1 };
  };
  const likeDetail =
    'LIKE clause on app.like is not represented yet; the table is marked unsupported';
  const inheritsDetail =
    'inheritance on app.child is not represented yet; the table is marked unsupported';
  assert.deepEqual(
    diagnostics.filter((diagnostic) => diagnostic.kind === 'flag').map(describeDiagnostic),
    [
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'app.like',
        message: likeDetail,
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'app.child',
        message: inheritsDetail,
      },
    ],
  );

  const like = model.tables.find((table) => table.schema === 'app' && table.name === 'like');
  assert.ok(like, 'the LIKE table imports');
  assert.deepEqual(like.columns, []);
  assert.deepEqual(like.unsupportedForms, [
    { form: 'like', detail: likeDetail, position: at('CREATE TABLE app.like') },
  ]);

  const child = model.tables.find((table) => table.schema === 'app' && table.name === 'child');
  assert.ok(child, 'the INHERITS table imports');
  assert.deepEqual(
    child.columns.map((column) => column.name),
    ['b'],
  );
  const parentPosition = at('app.parent');
  assert.deepEqual(child.unsupportedForms, [
    {
      form: 'inherits',
      detail: inheritsDetail,
      position: {
        offset: parentPosition.offset,
        line: parentPosition.line,
        column: parentPosition.column + 'CREATE TABLE app.child (b integer) INHERITS ('.length,
      },
    },
  ]);

  // The emitted flag must report the same location-derived position as the marker, not the
  // statement start: both are resolved once by `refuseForm` from the parent's `location`.
  const inheritsDiagnostic = diagnostics.find(
    (diagnostic) => diagnostic.kind === 'flag' && diagnostic.object === 'app.child',
  );
  assert.deepEqual(inheritsDiagnostic?.position, child.unsupportedForms[0]?.position);
});

test('records only stated referential actions and flags foreign-key extras', async () => {
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.child (a integer, b integer);`,
    `ALTER TABLE ONLY public.child ADD CONSTRAINT child_a_fkey FOREIGN KEY (a) REFERENCES public.parent(id) MATCH FULL ON UPDATE RESTRICT ON DELETE SET DEFAULT DEFERRABLE;`,
    `ALTER TABLE ONLY public.child ADD CONSTRAINT child_b_fkey FOREIGN KEY (b) REFERENCES public.parent(id) ON DELETE NO ACTION;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const child = model.tables.find((table) => table.name === 'child');
  assert.ok(child, 'the child table is imported');

  assert.deepEqual(child.foreignKeys, [
    {
      columns: ['a'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
      onUpdate: 'RESTRICT',
      onDelete: 'SET DEFAULT',
      deferrable: true,
    },
    {
      columns: ['b'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
  ]);

  // Deferrability is read into the model now; the attributes outside it stay flagged.
  // Diagnostics are emitted during statement translation, before canonicalization, so they
  // keep the source name even though the modeled constraint comes back unnamed.
  assert.deepEqual(
    diagnostics
      .filter((diagnostic) => diagnostic.kind === 'flag')
      .map((diagnostic) => diagnostic.message),
    ['dropped MATCH FULL on foreign key child_a_fkey from public.child'],
  );
});

test('canonicalizes column-level and table-level unique and check constraints', async () => {
  const dump = [
    `CREATE TABLE public.t (`,
    `    a integer UNIQUE,`,
    `    b integer CHECK (b > 0),`,
    `    c integer,`,
    `    d integer,`,
    `    CONSTRAINT t_named UNIQUE (c),`,
    `    CONSTRAINT t_d_key UNIQUE (d),`,
    `    CONSTRAINT t_c_check CHECK (c > 0),`,
    `    CHECK (a < c)`,
    `);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Column-level and table-level forms canonicalize alike: a unique constraint is its ordered
  // columns, a check constraint its expression, and both arrays sort deterministically. A name
  // that exactly matches PostgreSQL's conventional formula strips (`t_d_key`, `t_c_check`);
  // `t_named` does not match any formula and stays.
  assert.deepEqual(table.uniqueConstraints, [
    { columns: ['a'] },
    { name: 't_named', columns: ['c'] },
    { columns: ['d'] },
  ]);
  assert.deepEqual(table.checkConstraints, [
    { expression: 'a < c' },
    { expression: 'b > 0' },
    { expression: 'c > 0' },
  ]);
  // A constraint-backed index is never a standalone Index.
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test('normalizes a check expression between its parentheses, comments dropped', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer, CONSTRAINT t_range CHECK ((a > 0) AND (a < b)));`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_other CHECK (b /* note */ > 10);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The outer CHECK parentheses are not part of the stored expression, so rendering
  // `CHECK (<expression>)` round-trips; comments and extra whitespace are dropped, and the
  // normalizer tightens the space before an opening parenthesis, as it does for types.
  assert.deepEqual(table.checkConstraints, [
    { name: 't_range', expression: '(a > 0) AND(a < b)' },
    { name: 't_other', expression: 'b > 10' },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('imports ALTER TABLE ADD CONSTRAINT unique and check, reading attributes and flagging the rest', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer, c integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_key UNIQUE (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_check CHECK ((a > 0)) NOT VALID NO INHERIT;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_nd_key UNIQUE NULLS NOT DISTINCT (b) INCLUDE (c);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_def_key UNIQUE (c) DEFERRABLE INITIALLY DEFERRED;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // `t_a_key` matches PostgreSQL's formula for `UNIQUE (a)` and canonicalizes back to unnamed;
  // the other unique names do not match their formulas and stay. `t_check` names a
  // single-column expression with the generic shape, not the formula (`t_a_check`), so it
  // stays named too.
  assert.deepEqual(table.uniqueConstraints, [
    { columns: ['a'] },
    { name: 't_nd_key', columns: ['b'] },
    { name: 't_def_key', columns: ['c'], deferrable: true, initiallyDeferred: true },
  ]);
  assert.deepEqual(table.checkConstraints, [
    { name: 't_check', expression: '(a > 0)', enforcement: 'not-valid' },
  ]);

  // `NOT VALID` and deferrability are read into the model; the remaining unrepresentable
  // attributes are flagged and dropped, and the constraint itself imports.
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped NO INHERIT on check constraint t_check from public.t',
      'dropped NULLS NOT DISTINCT on unique constraint t_nd_key from public.t',
      'dropped INCLUDE on unique constraint t_nd_key from public.t',
    ],
  );
});

test('decodes NOT VALID and NOT ENFORCED distinctly on foreign keys and check constraints', async () => {
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT fk_valid FOREIGN KEY (a) REFERENCES public.parent(id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT fk_not_valid FOREIGN KEY (a) REFERENCES public.parent(id) NOT VALID;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT fk_not_enforced FOREIGN KEY (a) REFERENCES public.parent(id) NOT ENFORCED;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT fk_both FOREIGN KEY (a) REFERENCES public.parent(id) NOT VALID NOT ENFORCED;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ck_valid CHECK (a > 0);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ck_not_valid CHECK (a > 0) NOT VALID;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ck_not_enforced CHECK (a > 0) NOT ENFORCED;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ck_both CHECK (a > 0) NOT VALID NOT ENFORCED;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  const foreignKey = (name: string) =>
    table.foreignKeys.find((candidate) => candidate.name === name);
  const check = (name: string) =>
    table.checkConstraints.find((candidate) => candidate.name === name);

  // The normal shape carries no enforcement field at all.
  assert.equal('enforcement' in (foreignKey('fk_valid') ?? {}), false);
  assert.equal('enforcement' in (check('ck_valid') ?? {}), false);
  // `NOT VALID` carries `is_enforced: true` beside `skip_validation`; `NOT ENFORCED` omits it.
  assert.equal(foreignKey('fk_not_valid')?.enforcement, 'not-valid');
  assert.equal(foreignKey('fk_not_enforced')?.enforcement, 'not-enforced');
  assert.equal(check('ck_not_valid')?.enforcement, 'not-valid');
  assert.equal(check('ck_not_enforced')?.enforcement, 'not-enforced');
  // The combined wording collapses to the stronger state, never to the `NOT VALID` wording.
  assert.equal(foreignKey('fk_both')?.enforcement, 'not-enforced');
  assert.equal(check('ck_both')?.enforcement, 'not-enforced');

  // Every state is read, so nothing is flagged.
  assert.deepEqual(diagnostics, []);
});

test('folds inline constraint attributes into the preceding constraint', async () => {
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.t (`,
    `    a integer CONSTRAINT t_a_ck CHECK (a > 0) NOT ENFORCED,`,
    `    b integer REFERENCES public.parent(id) NOT ENFORCED,`,
    `    c integer UNIQUE DEFERRABLE INITIALLY DEFERRED,`,
    `    d integer PRIMARY KEY INITIALLY DEFERRED,`,
    `    e integer UNIQUE NOT DEFERRABLE,`,
    `    f integer CONSTRAINT t_f_ck CHECK (f > 0) ENFORCED,`,
    `    g integer REFERENCES public.parent(id) NOT DEFERRABLE`,
    `);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // `NOT ENFORCED` folds into an inline CHECK and FK; `INITIALLY DEFERRED` implies deferrable
  // and the pair applies sequentially to one constraint; `ENFORCED` and `NOT DEFERRABLE` are
  // the explicit defaults and are consumed without a flag.
  assert.deepEqual(table.checkConstraints, [
    { name: 't_a_ck', expression: 'a > 0', enforcement: 'not-enforced' },
    { name: 't_f_ck', expression: 'f > 0' },
  ]);
  assert.deepEqual(table.foreignKeys, [
    {
      columns: ['b'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
      enforcement: 'not-enforced',
    },
    {
      columns: ['g'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
  ]);
  assert.deepEqual(table.uniqueConstraints, [
    { columns: ['c'], deferrable: true, initiallyDeferred: true },
    { columns: ['e'] },
  ]);
  assert.deepEqual(table.primaryKey, { columns: ['d'], deferrable: true, initiallyDeferred: true });
  assert.deepEqual(diagnostics, []);
});

test('keeps flagging inline attributes on incompatible constraints', async () => {
  const dump = [
    `CREATE TABLE public.t (`,
    `    a integer CONSTRAINT t_a_nn NOT NULL DEFERRABLE,`,
    `    b integer CONSTRAINT t_b_nn NOT NULL NOT ENFORCED,`,
    `    c integer CONSTRAINT t_c_ck CHECK (c > 0) DEFERRABLE,`,
    `    d integer UNIQUE ENFORCED,`,
    `    e integer UNIQUE NOT ENFORCED,`,
    `    f integer DEFERRABLE,`,
    `    g integer NOT ENFORCED`,
    `);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The server rejects every one of these placements — including a bare attribute with no
  // preceding constraint; the raw parser accepts them, so the raw enum label is the
  // diagnostic. Each constraint still imports with its representable facts.
  assert.equal(table.columns[0]?.notNull, true);
  assert.equal(table.columns[0]?.notNullName, 't_a_nn');
  assert.equal(table.columns[1]?.notNull, true);
  assert.equal(table.columns[1]?.notNullName, 't_b_nn');
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped CONSTR_ATTR_DEFERRABLE on public.t.a from public.t',
      'dropped CONSTR_ATTR_NOT_ENFORCED on public.t.b from public.t',
      'dropped CONSTR_ATTR_DEFERRABLE on public.t.c from public.t',
      'dropped CONSTR_ATTR_ENFORCED on public.t.d from public.t',
      'dropped CONSTR_ATTR_NOT_ENFORCED on public.t.e from public.t',
      'dropped CONSTR_ATTR_DEFERRABLE on public.t.f from public.t',
      'dropped CONSTR_ATTR_NOT_ENFORCED on public.t.g from public.t',
    ],
  );
});

test('reads table-level deferrability on primary keys, unique constraints, and foreign keys', async () => {
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY (a) DEFERRABLE;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_key UNIQUE (b) INITIALLY DEFERRED;`,
    `CREATE TABLE public.u (c integer, d integer);`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_c_fkey FOREIGN KEY (c) REFERENCES public.parent(id) DEFERRABLE INITIALLY DEFERRED;`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_d_fkey FOREIGN KEY (d) REFERENCES public.parent(id) DEFERRABLE;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  const other = model.tables.find((candidate) => candidate.name === 'u');
  assert.ok(table && other, 'both tables are imported');

  // A primary key's deferrability is read now, not silently dropped.
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['a'], deferrable: true });
  // `INITIALLY DEFERRED` alone implies `DEFERRABLE`, and the generated `t_b_key` still strips.
  assert.deepEqual(table.uniqueConstraints, [
    { columns: ['b'], deferrable: true, initiallyDeferred: true },
  ]);
  // Both foreign keys carry their attributes and canonicalize their generated names.
  assert.deepEqual(other.foreignKeys, [
    {
      columns: ['c'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
      deferrable: true,
      initiallyDeferred: true,
    },
    {
      columns: ['d'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
      deferrable: true,
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('reads not-null constraints in every shape and strips only the generated name', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer, c integer, d integer, e integer);`,
    `ALTER TABLE public.t ADD CONSTRAINT t_a_not_null NOT NULL a;`,
    `ALTER TABLE public.t ADD CONSTRAINT custom_b_nn NOT NULL b;`,
    `ALTER TABLE public.t ADD NOT NULL c;`,
    `CREATE TABLE public.u (f integer CONSTRAINT u_f_not_null NOT NULL, g integer CONSTRAINT custom_g_nn NOT NULL);`,
    `CREATE TABLE public.v (h integer, CONSTRAINT v_h_not_null NOT NULL h);`,
    `CREATE TABLE public.w (i integer NOT NULL);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const columnsOf = (name: string) => {
    const table = model.tables.find((candidate) => candidate.name === name);
    assert.ok(table, `table ${name} is imported`);
    return Object.fromEntries(table.columns.map((column) => [column.name, column]));
  };

  // The generated `<table>_<column>_not_null` strips to unnamed in every shape: `ALTER ADD`
  // (`t_a_not_null`), an inline name (`u_f_not_null`), and a table-level name
  // (`v_h_not_null`). The bare `ADD NOT NULL c` and the unnamed inline declaration stay
  // unnamed.
  assert.deepEqual(columnsOf('t').a, { name: 'a', type: 'integer', notNull: true });
  assert.deepEqual(columnsOf('t').c, { name: 'c', type: 'integer', notNull: true });
  assert.deepEqual(columnsOf('u').f, { name: 'f', type: 'integer', notNull: true });
  assert.deepEqual(columnsOf('v').h, { name: 'h', type: 'integer', notNull: true });
  assert.deepEqual(columnsOf('w').i, { name: 'i', type: 'integer', notNull: true });
  // A name outside the formula stays named.
  assert.deepEqual(columnsOf('t').b, {
    name: 'b',
    type: 'integer',
    notNull: true,
    notNullName: 'custom_b_nn',
  });
  assert.deepEqual(columnsOf('u').g, {
    name: 'g',
    type: 'integer',
    notNull: true,
    notNullName: 'custom_g_nn',
  });
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes a truncated generated not-null name and keeps a collision-suffixed one', async () => {
  // The `_not_null` label leaves a 53-byte budget beside the 1-byte table, so the 60-byte
  // column gives up 8 bytes; the collision suffix gives up 9 instead. PG 18's live name is the
  // same formula, and the strip is unit-only here.
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(52)}_not_null`;
  const suffixed = `t_${'w'.repeat(51)}_not_null1`;
  const cases = [
    [generated, { name: longColumn, type: 'integer', notNull: true }],
    [suffixed, { name: longColumn, type: 'integer', notNull: true, notNullName: suffixed }],
  ] as const;

  for (const [name, expected] of cases) {
    const dump = [
      `CREATE TABLE public.t (${longColumn} integer);`,
      `ALTER TABLE ONLY public.t ADD CONSTRAINT ${name} NOT NULL ${longColumn};`,
    ].join('\n');
    const { model, diagnostics } = await importDump(dump);
    // Only the exact server form strips; the collision-suffixed name stays named.
    assert.deepEqual(model.tables[0]?.columns, [expected]);
    assert.deepEqual(diagnostics, []);
  }
});

test('merges duplicate not-null declarations in either order, flagging only real conflicts', async () => {
  // Unnamed ∪ named → named, whatever the order.
  const unnamedFirst = [
    `CREATE TABLE public.t (a integer NOT NULL);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT custom_nn NOT NULL a;`,
  ];
  const namedFirst = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT custom_nn NOT NULL a;`,
    `ALTER TABLE ONLY public.t ADD NOT NULL a;`,
  ];
  for (const statements of [unnamedFirst, namedFirst]) {
    const { model, diagnostics } = await importDump(statements.join('\n'));
    assert.deepEqual(model.tables[0]?.columns[0], {
      name: 'a',
      type: 'integer',
      notNull: true,
      notNullName: 'custom_nn',
    });
    assert.deepEqual(diagnostics, []);
  }

  // A generated-formula name reads as unnamed for the comparison, so the duplicate is
  // ignored and the strip leaves no name.
  const formulaDuplicate = await importDump(
    [
      `CREATE TABLE public.t (a integer);`,
      `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_not_null NOT NULL a;`,
      `ALTER TABLE ONLY public.t ADD NOT NULL a;`,
    ].join('\n'),
  );
  assert.deepEqual(formulaDuplicate.model.tables[0]?.columns[0], {
    name: 'a',
    type: 'integer',
    notNull: true,
  });
  assert.deepEqual(formulaDuplicate.diagnostics, []);

  // A generated formula name and a custom name are not a conflict: the formula reads as
  // unnamed, so the custom name wins in either order.
  for (const statements of [
    [
      `CREATE TABLE public.t (a integer);`,
      `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_not_null NOT NULL a;`,
      `ALTER TABLE ONLY public.t ADD CONSTRAINT custom_nn NOT NULL a;`,
    ],
    [
      `CREATE TABLE public.t (a integer);`,
      `ALTER TABLE ONLY public.t ADD CONSTRAINT custom_nn NOT NULL a;`,
      `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_not_null NOT NULL a;`,
    ],
  ]) {
    const { model, diagnostics } = await importDump(statements.join('\n'));
    assert.deepEqual(model.tables[0]?.columns[0], {
      name: 'a',
      type: 'integer',
      notNull: true,
      notNullName: 'custom_nn',
    });
    assert.deepEqual(diagnostics, []);
  }

  // Two different real names keep the first declaration and are flagged, never silent.
  for (const [names, kept] of [
    [['first_nn', 'second_nn'], 'first_nn'],
    [['second_nn', 'first_nn'], 'second_nn'],
  ] as const) {
    const dump = [
      `CREATE TABLE public.t (a integer);`,
      ...names.map((name) => `ALTER TABLE ONLY public.t ADD CONSTRAINT ${name} NOT NULL a;`),
    ].join('\n');
    const { model, diagnostics } = await importDump(dump);
    assert.deepEqual(model.tables[0]?.columns[0], {
      name: 'a',
      type: 'integer',
      notNull: true,
      notNullName: kept,
    });
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.message),
      ['dropped additional not-null constraint on public.t.a from public.t'],
    );
  }
});

test('merges a truncated generated not-null declaration with an unnamed one, whatever the order', async () => {
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(52)}_not_null`;
  const declarations = [
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${generated} NOT NULL ${longColumn};`,
    `ALTER TABLE ONLY public.t ADD NOT NULL ${longColumn};`,
  ];

  for (const order of [declarations, [...declarations].reverse()]) {
    const dump = [`CREATE TABLE public.t (${longColumn} integer);`, ...order].join('\n');
    const { model, diagnostics } = await importDump(dump);

    // The truncated generated name reads as unnamed for the one-fact comparison, so the
    // duplicate collapses and the strip leaves no name in either order.
    assert.deepEqual(model.tables[0]?.columns, [
      { name: longColumn, type: 'integer', notNull: true },
    ]);
    assert.deepEqual(diagnostics, []);
  }
});

test('flags not-null declarations whose column is absent', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE TABLE public.u (b integer, CONSTRAINT u_missing_not_null NOT NULL missing);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_missing_not_null NOT NULL missing;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The declaration is skipped, not applied, and the unknown column is named.
  assert.deepEqual(model.tables.find((table) => table.name === 't')?.columns, [
    { name: 'a', type: 'integer', notNull: false },
  ]);
  assert.deepEqual(model.tables.find((table) => table.name === 'u')?.columns, [
    { name: 'b', type: 'integer', notNull: false },
  ]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.u.missing' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t.missing' },
  ]);
  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /not-null constraint on unknown column public\.u\.missing/);
  assert.match(messages, /not-null constraint on unknown column public\.t\.missing/);
});

test('flags NOT VALID not-null declarations and keeps the enforced fact', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_not_null NOT NULL a NOT VALID;`,
    `CREATE TABLE public.u (b integer, CONSTRAINT u_b_not_null NOT NULL b NOT VALID);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The model carries the enforced not-null fact; the validation state is the named boundary.
  assert.deepEqual(model.tables.find((table) => table.name === 't')?.columns, [
    { name: 'a', type: 'integer', notNull: true },
  ]);
  assert.deepEqual(model.tables.find((table) => table.name === 'u')?.columns, [
    { name: 'b', type: 'integer', notNull: true },
  ]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.t' },
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.u' },
  ]);
  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /dropped NOT VALID on not-null constraint t_a_not_null from public\.t/);
  assert.match(messages, /dropped NOT VALID on not-null constraint u_b_not_null from public\.u/);
});

test('keeps a not-null name through DROP IDENTITY', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer CONSTRAINT custom_nn NOT NULL GENERATED ALWAYS AS IDENTITY);`,
    `ALTER TABLE public.t ALTER COLUMN a DROP IDENTITY;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Dropping the identity descriptor is an explicit copy of the column; the not-null fact and
  // its name survive, only the identity goes.
  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: true, notNullName: 'custom_nn' },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('marks a plain ADD PRIMARY KEY column not null', async () => {
  const declared = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE public.t ADD PRIMARY KEY (a);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(declared);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The key implies the not-null fact, and the implied fact is unnamed.
  assert.deepEqual(table.columns, [{ name: 'a', type: 'integer', notNull: true }]);
  assert.deepEqual(diagnostics, []);

  // The hand-written DDL now matches the pg_dump shape of the same database.
  const serverDump = [
    `CREATE TABLE public.t (a integer NOT NULL);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (a);`,
  ].join('\n');
  const { model: serverModel } = await importDump(serverDump);
  assert.deepEqual(diff(model, serverModel), []);
});

test('marks every column of a composite ADD PRIMARY KEY not null', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (a, b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: true },
    { name: 'b', type: 'integer', notNull: true },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('marks the consumed USING INDEX columns not null', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE UNIQUE INDEX t_ab_idx ON public.t USING btree (a, b);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_ab_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Both columns the consumed index backed are key columns, so both gain the not-null fact.
  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: true },
    { name: 'b', type: 'integer', notNull: true },
  ]);
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['a', 'b'] });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test('preserves a named not-null constraint when a primary key is added', async () => {
  const namedFirst = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT custom_nn NOT NULL a;`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (a);`,
  ];
  const primaryFirst = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT custom_nn NOT NULL a;`,
  ];

  for (const statements of [namedFirst, primaryFirst]) {
    const { model, diagnostics } = await importDump(statements.join('\n'));
    assert.deepEqual(model.tables[0]?.columns[0], {
      name: 'a',
      type: 'integer',
      notNull: true,
      notNullName: 'custom_nn',
    });
    assert.deepEqual(diagnostics, []);
  }
});

test('marks an inline CREATE TABLE primary-key column not null', async () => {
  const dump = `CREATE TABLE public.t (a integer PRIMARY KEY);`;

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.columns, [{ name: 'a', type: 'integer', notNull: true }]);
  assert.deepEqual(table.primaryKey, { columns: ['a'] });
  assert.deepEqual(diagnostics, []);
});

test('marks a table-level CREATE TABLE primary key declared before its column not null', async () => {
  const dump = `CREATE TABLE public.t (PRIMARY KEY (a), a integer);`;

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.columns, [{ name: 'a', type: 'integer', notNull: true }]);
  assert.deepEqual(table.primaryKey, { columns: ['a'] });
  assert.deepEqual(diagnostics, []);
});

test('marks an ADD COLUMN primary-key column not null', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE public.t ADD COLUMN b integer PRIMARY KEY;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: false },
    { name: 'b', type: 'integer', notNull: true },
  ]);
  assert.deepEqual(table.primaryKey, { columns: ['b'] });
  assert.deepEqual(diagnostics, []);
});

test('does not mark the columns of a rejected additional primary key', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (a);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Only the retained key's column is marked; the rejected key cannot mark `b`.
  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: true },
    { name: 'b', type: 'integer', notNull: false },
  ]);
  assert.deepEqual(table.primaryKey, { columns: ['a'] });
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.t' },
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    ['dropped additional primary key from public.t'],
  );
});

test('marks known key columns and ignores an unknown one', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (a, ghost);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The absent key column is skipped silently; the known one gains the fact.
  assert.deepEqual(table.columns, [{ name: 'a', type: 'integer', notNull: true }]);
  assert.deepEqual(table.primaryKey, { columns: ['a', 'ghost'] });
  assert.deepEqual(diagnostics, []);
});

test("marks a temporal primary key's period column not null", async () => {
  const dump = [
    `CREATE TABLE public.t (id integer, during int4range);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id, during WITHOUT OVERLAPS);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The period column is the last key and is not exempt; the temporal attribute itself is
  // still outside the model and flagged.
  assert.deepEqual(table.columns, [
    { name: 'id', type: 'integer', notNull: true },
    { name: 'during', type: 'int4range', notNull: true },
  ]);
  assert.deepEqual(table.primaryKey, { columns: ['id', 'during'] });
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.t' },
  ]);
});

test('attribute-carrying declarations round-trip against the unnamed model with an empty diff', async () => {
  const declared = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.t (a integer, b integer, c integer NOT NULL);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (a);`,
    `ALTER TABLE ONLY public.t ADD UNIQUE (b) DEFERRABLE INITIALLY DEFERRED;`,
    `ALTER TABLE ONLY public.t ADD CHECK (c > 0) NOT ENFORCED;`,
    `ALTER TABLE ONLY public.t ADD FOREIGN KEY (c) REFERENCES public.parent(id) NOT ENFORCED;`,
  ].join('\n');
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.t (a integer, b integer, c integer CONSTRAINT t_c_not_null NOT NULL);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_key UNIQUE (b) DEFERRABLE INITIALLY DEFERRED;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_c_check CHECK (c > 0) NOT ENFORCED;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_c_fkey FOREIGN KEY (c) REFERENCES public.parent(id) NOT ENFORCED;`,
  ].join('\n');

  const { model: declaredModel, diagnostics } = await importDump(declared);
  const { model: dumpModel } = await importDump(dump);

  // The dump's generated names and attributes read back as the model's unnamed declarations:
  // enforcement, deferrability, and the named not-null fact all survive the round trip.
  assert.deepEqual(diff(declaredModel, dumpModel), []);
  assert.deepEqual(diagnostics, []);
});

test('imports standalone indexes, unique and concurrent, in name order', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX t_b_idx ON public.t USING btree (b);`,
    `CREATE UNIQUE INDEX ON public.t (b);`,
    `CREATE INDEX CONCURRENTLY t_ab_idx ON public.t USING btree (a, b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The conventional `t_b_idx` is canonicalized to unnamed and sorts with the other unnamed
  // entry by insertion order; `concurrently` is stored only when the statement states it.
  assert.deepEqual(table.indexes, [
    { unique: false, columns: ['b'] },
    { unique: true, columns: ['b'] },
    { name: 't_ab_idx', unique: false, columns: ['a', 'b'], concurrently: true },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes only the exact conventional index name', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX t_b_idx ON public.t USING btree (b);`,
    `CREATE INDEX t_ab_idx ON public.t USING btree (a, b);`,
    `CREATE INDEX t_b_idx1 ON public.t USING btree (b);`,
    `CREATE INDEX t_a_b_idx ON public.t USING btree (a, b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The prediction joins columns with `_`, so `t_ab_idx` is not the conventional name for
  // `(a, b)` and is kept; a collision suffix (`t_b_idx1`) is beyond the offline prediction and
  // is kept too. The two exact predictions become unnamed and sort first by insertion order.
  assert.deepEqual(table.indexes, [
    { unique: false, columns: ['b'] },
    { unique: false, columns: ['a', 'b'] },
    { name: 't_ab_idx', unique: false, columns: ['a', 'b'] },
    { name: 't_b_idx1', unique: false, columns: ['b'] },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes a truncated generated index name and keeps a collision-suffixed one', async () => {
  // `makeObjectName` spends 4 bytes on `_idx` and its separator, so the 60-byte column gives
  // up 3 bytes to fit 63: the server form is `t_` plus 57 bytes plus `_idx`. A collision suffix
  // grows the label and the column part gives up 4 bytes instead.
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(57)}_idx`;
  const suffixed = `t_${'w'.repeat(56)}_idx1`;
  const dump = [
    `CREATE TABLE public.t (${longColumn} integer);`,
    `CREATE INDEX ${generated} ON public.t USING btree (${longColumn});`,
    `CREATE INDEX ${suffixed} ON public.t USING btree (${longColumn});`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Only the exact server form strips; the collision-suffixed name is beyond the offline
  // prediction and stays named (no unnamed entry shares its structure, so no guard fires).
  assert.deepEqual(table.indexes, [
    { unique: false, columns: [longColumn] },
    { name: suffixed, unique: false, columns: [longColumn] },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('keeps a conventional name when an unnamed twin exists, whatever the statement order', async () => {
  const statements = [
    `CREATE INDEX t_b_idx ON public.t USING btree (b);`,
    `CREATE INDEX ON public.t USING btree (b);`,
  ];
  const expected = [
    { unique: false, columns: ['b'] },
    { name: 't_b_idx', unique: false, columns: ['b'] },
  ];

  for (const order of [statements, [...statements].reverse()]) {
    const dump = [`CREATE TABLE public.t (a integer, b integer);`, ...order].join('\n');
    const { model, diagnostics } = await importDump(dump);
    const table = model.tables.find((candidate) => candidate.name === 't');
    assert.ok(table, 'the table is imported');

    // The guard keeps the name on the conventional entry: exactly one unnamed structural
    // entry survives in either order, and the result array is identical.
    assert.deepEqual(table.indexes, expected);
    assert.deepEqual(diagnostics, []);
  }
});

test('keeps a truncated conventional index name when an unnamed twin exists, whatever the statement order', async () => {
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(57)}_idx`;
  const statements = [
    `CREATE INDEX ${generated} ON public.t USING btree (${longColumn});`,
    `CREATE INDEX ON public.t USING btree (${longColumn});`,
  ];
  const expected = [
    { unique: false, columns: [longColumn] },
    { name: generated, unique: false, columns: [longColumn] },
  ];

  for (const order of [statements, [...statements].reverse()]) {
    const dump = [`CREATE TABLE public.t (${longColumn} integer);`, ...order].join('\n');
    const { model, diagnostics } = await importDump(dump);
    const table = model.tables.find((candidate) => candidate.name === 't');
    assert.ok(table, 'the table is imported');

    // The guard keeps the name on the truncated conventional entry: exactly one unnamed
    // structural entry survives in either order, as for the short-name form.
    assert.deepEqual(table.indexes, expected);
    assert.deepEqual(diagnostics, []);
  }
});

test('a conventional name round-trips against an unnamed declaration with an empty diff', async () => {
  const named = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX t_b_idx ON public.t USING btree (b);`,
  ].join('\n');
  const unnamed = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX ON public.t USING btree (b);`,
  ].join('\n');

  const { model: baseline } = await importDump(named);
  const { model: target } = await importDump(unnamed);
  assert.deepEqual(diff(baseline, target), []);
});

test('canonicalizes the conventional primary-key name', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, CONSTRAINT t_pkey PRIMARY KEY (a));`,
    `CREATE TABLE public.u (b integer, CONSTRAINT u_custom_pkey PRIMARY KEY (b));`,
    `CREATE TABLE public.v (c integer, CONSTRAINT v_pkey1 PRIMARY KEY (c));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const primaryKeyOf = (name: string) =>
    model.tables.find((table) => table.name === name)?.primaryKey;

  // PostgreSQL names an unnamed primary key `<table>_pkey`; a collision suffix (`v_pkey1`) and
  // any other name (`u_custom_pkey`) are outside the formula and stay named. There is no twin
  // guard: PostgreSQL allows one primary key per table.
  assert.deepEqual(primaryKeyOf('t'), { columns: ['a'] });
  assert.deepEqual(primaryKeyOf('u'), { name: 'u_custom_pkey', columns: ['b'] });
  assert.deepEqual(primaryKeyOf('v'), { name: 'v_pkey1', columns: ['c'] });
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes a truncated generated primary-key name', async () => {
  // A 63-byte table name leaves `_pkey` its 5 bytes only after the table part gives up 5 bytes,
  // so the server names the primary key with a 58-byte table part. A name one byte short of the
  // server form is outside the formula and stays named.
  const longTable = 't'.repeat(63);
  const generated = `${'t'.repeat(58)}_pkey`;
  const nearMissTable = 'u'.repeat(63);
  const nearMiss = `${'u'.repeat(57)}_pkey`;
  const dump = [
    `CREATE TABLE public.${longTable} (c integer, CONSTRAINT ${generated} PRIMARY KEY (c));`,
    `CREATE TABLE public.${nearMissTable} (c integer, CONSTRAINT ${nearMiss} PRIMARY KEY (c));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const primaryKeyOf = (name: string) =>
    model.tables.find((candidate) => candidate.name === name)?.primaryKey;

  assert.deepEqual(primaryKeyOf(longTable), { columns: ['c'] });
  assert.deepEqual(primaryKeyOf(nearMissTable), { name: nearMiss, columns: ['c'] });
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes only the exact conventional unique-constraint name', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_key UNIQUE (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_key UNIQUE (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_key1 UNIQUE (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_b_key UNIQUE (a, b);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_a_key UNIQUE (a, b);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_ab_key UNIQUE (a, b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Only the exact `<table>_<cols>_key` formula strips, in the constraint's own column order:
  // `t_b_key` names the wrong column for `(a)`, `t_a_key1` is a collision suffix,
  // `t_b_a_key` lists the columns in the wrong order, and `t_ab_key` lacks the separator.
  assert.deepEqual(table.uniqueConstraints, [
    { columns: ['a'] },
    { name: 't_a_key1', columns: ['a'] },
    { name: 't_b_key', columns: ['a'] },
    { columns: ['a', 'b'] },
    { name: 't_ab_key', columns: ['a', 'b'] },
    { name: 't_b_a_key', columns: ['a', 'b'] },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes a truncated generated unique-constraint name and keeps a collision-suffixed one', async () => {
  // The `_key` label leaves a 58-byte budget beside the 1-byte table, so the 60-byte column
  // gives up 3 bytes; the collision suffix gives up 4 instead.
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(57)}_key`;
  const suffixed = `t_${'w'.repeat(56)}_key1`;
  const dump = [
    `CREATE TABLE public.t (${longColumn} integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${generated} UNIQUE (${longColumn});`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${suffixed} UNIQUE (${longColumn});`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Only the exact server form strips; the collision-suffixed name stays named.
  assert.deepEqual(table.uniqueConstraints, [
    { columns: [longColumn] },
    { name: suffixed, columns: [longColumn] },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes only the exact conventional foreign-key name', async () => {
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.parent2 (x integer, y integer, PRIMARY KEY (x, y));`,
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_fkey FOREIGN KEY (a) REFERENCES public.parent(id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_fkey FOREIGN KEY (a) REFERENCES public.parent(id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_fkey1 FOREIGN KEY (a) REFERENCES public.parent(id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_b_fkey FOREIGN KEY (a, b) REFERENCES public.parent2(x, y);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_a_fkey FOREIGN KEY (a, b) REFERENCES public.parent2(x, y);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_ab_fkey FOREIGN KEY (a, b) REFERENCES public.parent2(x, y);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Only the exact `<table>_<cols>_fkey` formula strips, in the constraint's own column order:
  // `t_b_fkey` names the wrong column for `(a)`, `t_a_fkey1` is a collision suffix,
  // `t_b_a_fkey` lists the columns in the wrong order, and `t_ab_fkey` lacks the separator.
  assert.deepEqual(table.foreignKeys, [
    {
      columns: ['a'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
    {
      name: 't_a_fkey1',
      columns: ['a'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
    {
      name: 't_b_fkey',
      columns: ['a'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
    {
      columns: ['a', 'b'],
      referencedTable: { schema: 'public', name: 'parent2' },
      referencedColumns: ['x', 'y'],
    },
    {
      name: 't_ab_fkey',
      columns: ['a', 'b'],
      referencedTable: { schema: 'public', name: 'parent2' },
      referencedColumns: ['x', 'y'],
    },
    {
      name: 't_b_a_fkey',
      columns: ['a', 'b'],
      referencedTable: { schema: 'public', name: 'parent2' },
      referencedColumns: ['x', 'y'],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes a truncated generated foreign-key name and keeps a collision-suffixed one', async () => {
  // The `_fkey` label leaves a 57-byte budget beside the 1-byte table, so the 60-byte column
  // gives up 4 bytes; the collision suffix gives up 5 instead.
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(56)}_fkey`;
  const suffixed = `t_${'w'.repeat(55)}_fkey1`;
  const parent = { schema: 'public', name: 'parent' };
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.t (${longColumn} integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${generated} FOREIGN KEY (${longColumn}) REFERENCES public.parent(id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${suffixed} FOREIGN KEY (${longColumn}) REFERENCES public.parent(id);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Only the exact server form strips; the collision-suffixed name stays named.
  assert.deepEqual(table.foreignKeys, [
    { columns: [longColumn], referencedTable: parent, referencedColumns: ['id'] },
    {
      name: suffixed,
      columns: [longColumn],
      referencedTable: parent,
      referencedColumns: ['id'],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes only the exact conventional check-constraint name', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_check CHECK (a > 0);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_check CHECK (a > 0);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_check CHECK (a > 0 AND b > 0);`,
    `CREATE TABLE public.u (c integer);`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_c_check CHECK (c IS NOT NULL);`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_check CHECK (true);`,
    `CREATE TABLE public.v (d integer);`,
    `ALTER TABLE ONLY public.v ADD CONSTRAINT v_check CHECK (d > 0);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const checksOf = (name: string) =>
    model.tables.find((candidate) => candidate.name === name)?.checkConstraints;

  // A single-column expression strips only as `<table>_<col>_check`: `t_b_check` names the
  // wrong column for `a > 0`, and a generic `<table>_check` on a single-column expression
  // (`v_check`) stays, because PostgreSQL would have assigned `v_d_check`. A multi-column
  // expression (`t_check`) and a zero-column one (`u_check`) are the generic shape and strip.
  assert.deepEqual(checksOf('t'), [
    { expression: 'a > 0' },
    { name: 't_b_check', expression: 'a > 0' },
    { expression: 'a > 0 AND b > 0' },
  ]);
  assert.deepEqual(checksOf('u'), [{ expression: 'c IS NOT NULL' }, { expression: 'true' }]);
  assert.deepEqual(checksOf('v'), [{ name: 'v_check', expression: 'd > 0' }]);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes a truncated generated check-constraint name and keeps a collision-suffixed one', async () => {
  // The `_check` label leaves a 56-byte budget beside the 1-byte table, so the 60-byte column
  // gives up 5 bytes; the collision suffix gives up 6 instead.
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(55)}_check`;
  const suffixed = `t_${'w'.repeat(54)}_check1`;
  const dump = [
    `CREATE TABLE public.t (${longColumn} integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${generated} CHECK (${longColumn} > 0);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${suffixed} CHECK (${longColumn} > 0);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Only the exact server form strips; the collision-suffixed name stays named.
  assert.deepEqual(table.checkConstraints, [
    { expression: `${longColumn} > 0` },
    { name: suffixed, expression: `${longColumn} > 0` },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('keeps a conventional unique name when an unnamed twin exists, whatever the statement order', async () => {
  const statements = [
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_key UNIQUE (a);`,
    `ALTER TABLE ONLY public.t ADD UNIQUE (a);`,
  ];
  const expected = [{ columns: ['a'] }, { name: 't_a_key', columns: ['a'] }];

  for (const order of [statements, [...statements].reverse()]) {
    const dump = [`CREATE TABLE public.t (a integer, b integer);`, ...order].join('\n');
    const { model, diagnostics } = await importDump(dump);
    const table = model.tables.find((candidate) => candidate.name === 't');
    assert.ok(table, 'the table is imported');

    // The guard keeps the name on the conventional entry: exactly one unnamed entry survives
    // in either order, so no duplicate unnamed entry is manufactured.
    assert.deepEqual(table.uniqueConstraints, expected);
    assert.deepEqual(diagnostics, []);
  }
});

test('keeps a truncated conventional unique name when an unnamed twin exists, whatever the statement order', async () => {
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(57)}_key`;
  const statements = [
    `ALTER TABLE ONLY public.t ADD CONSTRAINT ${generated} UNIQUE (${longColumn});`,
    `ALTER TABLE ONLY public.t ADD UNIQUE (${longColumn});`,
  ];
  const expected = [{ columns: [longColumn] }, { name: generated, columns: [longColumn] }];

  for (const order of [statements, [...statements].reverse()]) {
    const dump = [`CREATE TABLE public.t (${longColumn} integer);`, ...order].join('\n');
    const { model, diagnostics } = await importDump(dump);
    const table = model.tables.find((candidate) => candidate.name === 't');
    assert.ok(table, 'the table is imported');

    // The guard keeps the name on the truncated conventional entry: exactly one unnamed
    // structural entry survives in either order.
    assert.deepEqual(table.uniqueConstraints, expected);
    assert.deepEqual(diagnostics, []);
  }
});

test('keeps a conventional foreign-key name when an unnamed twin exists, whatever the statement order', async () => {
  const statements = [
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_fkey FOREIGN KEY (a) REFERENCES public.parent(id);`,
    `ALTER TABLE ONLY public.t ADD FOREIGN KEY (a) REFERENCES public.parent(id);`,
  ];
  const parent = { schema: 'public', name: 'parent' };
  const expected = [
    { columns: ['a'], referencedTable: parent, referencedColumns: ['id'] },
    { name: 't_a_fkey', columns: ['a'], referencedTable: parent, referencedColumns: ['id'] },
  ];

  for (const order of [statements, [...statements].reverse()]) {
    const dump = [
      `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
      `CREATE TABLE public.t (a integer);`,
      ...order,
    ].join('\n');
    const { model, diagnostics } = await importDump(dump);
    const table = model.tables.find((candidate) => candidate.name === 't');
    assert.ok(table, 'the table is imported');

    assert.deepEqual(table.foreignKeys, expected);
    assert.deepEqual(diagnostics, []);
  }
});

test('strips a conventional foreign-key name beside a twin differing only in an action', async () => {
  const statements = [
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_fkey FOREIGN KEY (a) REFERENCES public.parent(id);`,
    `ALTER TABLE ONLY public.t ADD FOREIGN KEY (a) REFERENCES public.parent(id) ON DELETE CASCADE;`,
  ];
  const parent = { schema: 'public', name: 'parent' };
  const plain = { columns: ['a'], referencedTable: parent, referencedColumns: ['id'] };
  const cascading = {
    columns: ['a'],
    referencedTable: parent,
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  };
  const dump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.t (a integer);`,
  ];

  // The twin guard's key is equality-minus-name: the named foreign key differs from the
  // unnamed twin in `onDelete`, so it is not a twin, stripping manufactures no duplicate, and
  // the name is stripped. The core diff's narrower `foreignKeyIdentity` (columns and target
  // only) would have treated them as twins and kept the name, silently losing the action —
  // equality-minus-name here is deliberate.
  const { model: first } = await importDump([...dump, ...statements].join('\n'));
  assert.deepEqual(first.tables.find((candidate) => candidate.name === 't')?.foreignKeys, [
    plain,
    cascading,
  ]);
  const { model: second } = await importDump([...dump, ...[...statements].reverse()].join('\n'));
  assert.deepEqual(second.tables.find((candidate) => candidate.name === 't')?.foreignKeys, [
    cascading,
    plain,
  ]);
});

test('keeps a conventional check name when an unnamed twin exists, whatever the statement order', async () => {
  const statements = [
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_check CHECK (a > 0);`,
    `ALTER TABLE ONLY public.t ADD CHECK (a > 0);`,
  ];
  const expected = [{ expression: 'a > 0' }, { name: 't_a_check', expression: 'a > 0' }];

  for (const order of [statements, [...statements].reverse()]) {
    const dump = [`CREATE TABLE public.t (a integer);`, ...order].join('\n');
    const { model, diagnostics } = await importDump(dump);
    const table = model.tables.find((candidate) => candidate.name === 't');
    assert.ok(table, 'the table is imported');

    assert.deepEqual(table.checkConstraints, expected);
    assert.deepEqual(diagnostics, []);
  }
});

test('a conventional constraint name round-trips against an unnamed declaration with an empty diff', async () => {
  const named = [
    `CREATE TABLE public.parent (x integer, y integer);`,
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_key UNIQUE (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_b_fkey FOREIGN KEY (a, b) REFERENCES public.parent(x, y);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_check CHECK (a > 0);`,
  ].join('\n');
  const unnamed = [
    `CREATE TABLE public.parent (x integer, y integer);`,
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY (a);`,
    `ALTER TABLE ONLY public.t ADD UNIQUE (a);`,
    `ALTER TABLE ONLY public.t ADD FOREIGN KEY (a, b) REFERENCES public.parent(x, y);`,
    `ALTER TABLE ONLY public.t ADD CHECK (a > 0);`,
  ].join('\n');

  const { model: baseline } = await importDump(named);
  const { model: target } = await importDump(unnamed);
  assert.deepEqual(diff(baseline, target), []);
});

test('keeps a check name the best-effort formula does not predict', async () => {
  const named = [
    `CREATE TABLE public.t (a timestamp);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_check CHECK (EXTRACT(epoch FROM a) = 0);`,
  ].join('\n');
  const unnamed = [
    `CREATE TABLE public.t (a timestamp);`,
    `ALTER TABLE ONLY public.t ADD CHECK (EXTRACT(epoch FROM a) = 0);`,
  ].join('\n');

  const { model } = await importDump(named);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The lexical scan counts `epoch` as a column reference — it is not a function name, a type
  // after `::`, a CAST alias, or a key word — so the helper predicts `t_check`, while
  // PostgreSQL cooks the expression to one column, `a`, and names the constraint `t_a_check`.
  // The name therefore stays, and an import compared against an unnamed declaration of the
  // same check still reads changed: the fail-safe side of the best-effort formula.
  assert.deepEqual(table.checkConstraints, [
    { name: 't_a_check', expression: 'EXTRACT(epoch FROM a) = 0' },
  ]);
  const { model: expected } = await importDump(unnamed);
  assert.deepEqual(diff(model, expected), [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 't' },
      changes: [
        {
          kind: 'check-constraint-changed',
          before: { name: 't_a_check', expression: 'EXTRACT(epoch FROM a) = 0' },
          after: { expression: 'EXTRACT(epoch FROM a) = 0' },
        },
      ],
    },
  ]);
});

test('an unnamed foreign key without referenced columns round-trips against a dump', async () => {
  const declared = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.child (a integer);`,
    `ALTER TABLE ONLY public.child ADD CONSTRAINT child_a_fkey FOREIGN KEY (a) REFERENCES public.parent;`,
  ].join('\n');
  const serverDump = [
    `CREATE TABLE public.parent (id integer PRIMARY KEY);`,
    `CREATE TABLE public.child (a integer);`,
    `ALTER TABLE ONLY public.child ADD CONSTRAINT child_a_fkey FOREIGN KEY (a) REFERENCES public.parent(id);`,
  ].join('\n');

  const { model: declaredModel } = await importDump(declared);
  const { model: serverModel } = await importDump(serverDump);

  // Both declarations canonicalize `child_a_fkey` back to unnamed; the server dump carries the
  // concrete referenced-column list, but the declaration's omission resolves against its own
  // model's referenced-table primary key (`public.parent.id`), so the two compare equal.
  assert.deepEqual(diff(declaredModel, serverModel), []);
});

test('skips whole indexes with elements or clauses outside the minimal envelope', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX t_hash_idx ON public.t USING hash (a);`,
    `CREATE INDEX t_desc_idx ON public.t (a DESC);`,
    `CREATE INDEX t_nulls_idx ON public.t (a NULLS FIRST);`,
    `CREATE INDEX t_opclass_idx ON public.t (a text_pattern_ops);`,
    `CREATE INDEX t_collate_idx ON public.t (a COLLATE "C");`,
    `CREATE INDEX t_tablespace_idx ON public.t (a) TABLESPACE pg_default;`,
    `CREATE INDEX t_storage_idx ON public.t (a) WITH (fillfactor = 70);`,
    `CREATE UNIQUE INDEX t_nd_idx ON public.t (a) NULLS NOT DISTINCT;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // An index is never partially imported: every statement outside the envelope is skipped
  // whole and named.
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(
    diagnostics.map(summarize),
    [
      'public.t_hash_idx',
      'public.t_desc_idx',
      'public.t_nulls_idx',
      'public.t_opclass_idx',
      'public.t_collate_idx',
      'public.t_tablespace_idx',
      'public.t_storage_idx',
      'public.t_nd_idx',
    ].map((object) => ({ kind: 'skip', code: 'unsupported-statement', object })),
  );

  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /CREATE INDEX public\.t_hash_idx \(access method hash\)/);
  assert.match(messages, /CREATE INDEX public\.t_desc_idx \(non-default ordering\)/);
  assert.match(messages, /CREATE INDEX public\.t_nulls_idx \(non-default NULLS ordering\)/);
  assert.match(messages, /CREATE INDEX public\.t_opclass_idx \(operator class\)/);
  assert.match(messages, /CREATE INDEX public\.t_collate_idx \(collation\)/);
  assert.match(messages, /CREATE INDEX public\.t_tablespace_idx \(tablespace\)/);
  assert.match(messages, /CREATE INDEX public\.t_storage_idx \(storage parameters\)/);
  assert.match(messages, /CREATE INDEX public\.t_nd_idx \(NULLS NOT DISTINCT\)/);
});

test('names an unnamed skipped index by its owning table identity', async () => {
  const dump = [`CREATE TABLE app.t (a integer);`, `CREATE INDEX ON app.t (a DESC);`].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The source named no index, so the finding keeps the table identity rather than inventing one.
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.t',
      message: 'skipped CREATE INDEX app.t (non-default ordering)',
    },
  ]);
});

test('flags and drops IF NOT EXISTS on a named standalone index', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE INDEX IF NOT EXISTS t_a_idx ON public.t USING btree (a);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The conventional `t_a_idx` still canonicalizes to unnamed; the flag names the
  // schema-qualified source index, which the model no longer carries.
  assert.deepEqual(table.indexes, [{ unique: false, columns: ['a'] }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_idx',
      message: 'dropped IF NOT EXISTS from public.t_a_idx',
    },
  ]);
});

test('rejects IF NOT EXISTS on an unnamed CREATE INDEX as a syntax error', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE INDEX IF NOT EXISTS ON public.t (a);`,
    `CREATE TABLE public.after (id integer);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // After `IF NOT EXISTS` the grammar needs an index name; `ON` is reserved and cannot be one, so
  // the unnamed form cannot carry the clause. The statement fails at that `ON` with `syntax error
  // at or near "ON"`, while its neighbours still import.
  assert.deepEqual(
    model.tables.map((table) => table.name),
    ['after', 't'],
  );
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(table.indexes, []);
  assert.equal(diagnostics.length, 1);
  const [diagnostic] = diagnostics;
  assert.ok(diagnostic, 'the failure is reported');
  assert.deepEqual(summarize(diagnostic), { kind: 'error', code: 'parse-failure' });
  assert.match(diagnostic.message, /syntax error at or near "ON"/);
  assert.deepEqual(diagnostic.position, {
    offset: dump.indexOf('ON public'),
    line: 2,
    column: 28,
  });
});

test('flags IF NOT EXISTS on a unique concurrent named index', async () => {
  const dump = [
    `CREATE TABLE public.t (b integer);`,
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS custom_b_idx ON public.t USING btree (b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // A non-conventional name survives canonicalization, so the flag and the model name agree.
  assert.deepEqual(table.indexes, [
    { name: 'custom_b_idx', unique: true, columns: ['b'], concurrently: true },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.custom_b_idx',
      message: 'dropped IF NOT EXISTS from public.custom_b_idx',
    },
  ]);
});

test('skips an IF NOT EXISTS index whole when ordering falls outside the envelope', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX IF NOT EXISTS t_i_idx ON public.t USING btree (a DESC);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // An index is never partially imported: the whole-statement skip is the only finding, and
  // the dropped clause is moot.
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_i_idx',
      message: 'skipped CREATE INDEX public.t_i_idx (non-default ordering)',
    },
  ]);
});

test('skips an IF NOT EXISTS index whole when its table is not imported', async () => {
  const dump = `CREATE INDEX IF NOT EXISTS x_idx ON public.missing (a);`;

  const { model, diagnostics } = await importDump(dump);

  // The table gate wins: the clause is moot on an index that never imports.
  assert.deepEqual(model.tables, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.x_idx',
      message: 'skipped CREATE INDEX public.x_idx (table not imported)',
    },
  ]);
});

test('flags IF NOT EXISTS once per statement, in statement order', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX IF NOT EXISTS custom_a_idx ON public.t (a);`,
    `CREATE INDEX IF NOT EXISTS custom_b_idx ON public.t (b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Two flags, one per statement, in source order; the named indexes sort by name.
  assert.deepEqual(table.indexes, [
    { name: 'custom_a_idx', unique: false, columns: ['a'] },
    { name: 'custom_b_idx', unique: false, columns: ['b'] },
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped IF NOT EXISTS from public.custom_a_idx',
      'dropped IF NOT EXISTS from public.custom_b_idx',
    ],
  );
});

test('consumes a plain unique index into a USING INDEX constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `CREATE UNIQUE INDEX t_b_idx ON public.t USING btree (b);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_key UNIQUE USING INDEX t_a_idx;`,
    `ALTER TABLE ONLY public.t ADD UNIQUE USING INDEX t_b_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The constraint absorbs the index, taking the stated name or the index's when unnamed; no
  // standalone Index survives. A swallowed name that matches the conventional unique formula
  // (`t_a_key` for `(a)`) canonicalizes back to unnamed; `t_b_idx` is an index name, not the
  // formula for `(b)`, so it stays named.
  assert.deepEqual(table.uniqueConstraints, [
    { columns: ['a'] },
    { name: 't_b_idx', columns: ['b'] },
  ]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test('reads deferrability from a USING INDEX unique constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD UNIQUE USING INDEX t_a_idx DEFERRABLE INITIALLY DEFERRED;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The consumed index's constraint still reads the attributes the statement states; its name
  // is the index's (`t_a_idx`), which is not the unique formula for `(a)` and stays.
  assert.deepEqual(table.uniqueConstraints, [
    { name: 't_a_idx', columns: ['a'], deferrable: true, initiallyDeferred: true },
  ]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test('models inline and added exclusion constraints without diagnostics', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, EXCLUDE USING gist (a WITH =));`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_excl EXCLUDE USING gist (a WITH <>);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.exclusionConstraints, [
    { name: 't_excl', elements: 'a WITH <>' },
    { elements: 'a WITH =' },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('models exclusion clauses, deferrability, and non-default operator-class text', async () => {
  const dump = [
    `CREATE TABLE public.t (a text, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_excl EXCLUDE USING gist (a text_pattern_ops WITH =, (lower(a)) WITH <>) WHERE (b > 0) DEFERRABLE INITIALLY DEFERRED;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.exclusionConstraints, [
    {
      name: 't_excl',
      elements: 'a text_pattern_ops WITH =,(lower(a)) WITH <>',
      where: '(b > 0)',
      deferrable: true,
      initiallyDeferred: true,
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('reads an exclusion WHERE predicate that contains NOT as an operator', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT is_not_excl EXCLUDE USING gist (a WITH =) WHERE (a IS NOT NULL);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT not_in_excl EXCLUDE USING gist (b WITH =) WHERE (b NOT IN (1, 2));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.exclusionConstraints, [
    { name: 'is_not_excl', elements: 'a WITH =', where: '(a IS NOT NULL)' },
    { name: 'not_in_excl', elements: 'b WITH =', where: '(b NOT IN(1,2))' },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('bounds an inline exclusion WHERE predicate before a trailing column and constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, EXCLUDE USING gist (a WITH =) WHERE (a > 0), b integer, CHECK (b > 0));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(
    table.columns.map((candidate) => candidate.name),
    ['a', 'b'],
  );
  assert.deepEqual(table.exclusionConstraints, [{ elements: 'a WITH =', where: '(a > 0)' }]);
  assert.deepEqual(table.checkConstraints, [{ expression: 'b > 0' }]);
  assert.deepEqual(diagnostics, []);
});

test('models an exclusion constraint and still flags its backing-index comment', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_excl EXCLUDE USING gist (a WITH =);`,
    `COMMENT ON INDEX public.t_a_excl IS 'idx note';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.exclusionConstraints, [{ elements: 'a WITH =' }]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_excl',
      message: 'dropped comment from public.t_a_excl',
    },
  ]);
});

test('models a named exclusion constraint and flags its unqualified backing-index comment', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT custom_excl_name EXCLUDE USING gist (a WITH =);`,
    `COMMENT ON INDEX custom_excl_name IS 'idx note';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The recorded conname resolves against the draft's schema, so the flag names the
  // schema-qualified index even when the dump left it unqualified. The constraint's own name is
  // not the generated `_excl` form, so it stays.
  assert.deepEqual(model.tables[0]!.exclusionConstraints, [
    { name: 'custom_excl_name', elements: 'a WITH =' },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.custom_excl_name',
      message: 'dropped comment from public.custom_excl_name',
    },
  ]);
});

test('flags a comment on an inline exclusion backing index', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, CONSTRAINT t_a_excl EXCLUDE USING gist (a WITH =));`,
    `COMMENT ON INDEX public.t_a_excl IS 'idx note';`,
  ].join('\n');

  const { diagnostics } = await importDump(dump);

  // The inline declaration is modeled with its generated name stripped; the conname is still
  // recorded for the later `COMMENT ON INDEX` so the backing-index comment takes the precise flag.
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_excl',
      message: 'dropped comment from public.t_a_excl',
    },
  ]);
});

test('carries the constraint comment while flagging only its backing-index comment', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_excl EXCLUDE USING gist (a WITH =);`,
    `COMMENT ON INDEX public.t_a_excl IS 'idx note';`,
    `COMMENT ON CONSTRAINT t_a_excl ON public.t IS 'constraint note';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]!.exclusionConstraints, [
    { elements: 'a WITH =', comment: 'constraint note' },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_excl',
      message: 'dropped comment from public.t_a_excl',
    },
  ]);
});

test('keeps the generic flag for an unknown index beside an exclusion constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_excl EXCLUDE USING gist (a WITH =);`,
    `COMMENT ON INDEX public.unrelated_idx IS 'x';`,
  ].join('\n');

  const { diagnostics } = await importDump(dump);

  // An unrelated index name must not be captured by the recorded exclusion names.
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.unrelated_idx',
      message: 'dropped comment from public.unrelated_idx',
    },
  ]);
});

test('keeps the generic flag for an unnamed inline exclusion', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, EXCLUDE USING gist (a WITH =));`,
    `COMMENT ON INDEX public.t_a_excl IS 'idx note';`,
  ].join('\n');

  const { diagnostics } = await importDump(dump);

  // The dump carries no conname for an unnamed inline EXCLUDE, so there is no backing name to
  // resolve; the comment keeps the generic flag rather than gaining a synthesized index name.
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_excl',
      message: 'dropped comment from public.t_a_excl',
    },
  ]);
});

test('keeps diagnostic order stable across exclusion backing-index comments', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_excl EXCLUDE USING gist (a WITH =);`,
    `COMMENT ON INDEX public.t_a_excl IS 'first';`,
    `COMMENT ON INDEX public.other_idx IS 'unrelated';`,
    `COMMENT ON CONSTRAINT t_a_excl ON public.t IS 'constraint note';`,
    `COMMENT ON INDEX public.t_a_excl IS 'second';`,
  ].join('\n');

  const { diagnostics } = await importDump(dump);

  // The constraint's own comment is modeled, so only the backing-index comments are flagged,
  // in statement order, and no existing diagnostic moves.
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_excl',
      message: 'dropped comment from public.t_a_excl',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.other_idx',
      message: 'dropped comment from public.other_idx',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_excl',
      message: 'dropped comment from public.t_a_excl',
    },
  ]);
});

test('skips a USING INDEX constraint whole when the index cannot back it', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX t_a_idx ON public.t (a);`,
    `CREATE UNIQUE INDEX t_b_idx ON public.t ((b + 1));`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_key UNIQUE USING INDEX t_a_idx;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_key UNIQUE USING INDEX t_b_idx;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_missing_key UNIQUE USING INDEX t_missing;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The non-unique index stays standalone, canonicalized to unnamed; the expression index
  // imports whole, and every USING INDEX constraint that cannot consume a plain unique index
  // is skipped and named.
  assert.deepEqual(table.uniqueConstraints, []);
  assert.deepEqual(table.indexes, [
    { unique: false, columns: ['a'] },
    { name: 't_b_idx', unique: true, columns: [{ expression: '(b + 1)' }] },
  ]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
  ]);

  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /unique constraint t_a_key on public\.t \(USING INDEX t_a_idx\)/);
  assert.match(
    messages,
    /skipped USING INDEX t_b_idx \(expression, partial, or INCLUDE index cannot back a constraint\)/,
  );
  assert.match(messages, /unique constraint t_missing_key on public\.t \(USING INDEX t_missing\)/);
});

test('consumes a plain unique index into a USING INDEX primary key', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The key absorbs the index, taking the stated name; no standalone Index survives.
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['a'] });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test("consumes the primary key's named index, not another unique index", async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `CREATE UNIQUE INDEX t_b_idx ON public.t USING btree (b);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_b_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Resolution is name-exact: the referenced index backs the key, while the unreferenced one
  // survives as a standalone index and canonicalizes to unnamed.
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['b'] });
  assert.deepEqual(table.indexes, [{ unique: true, columns: ['a'] }]);
  assert.deepEqual(diagnostics, []);
});

test('takes the index name and deferrability for an unnamed USING INDEX primary key', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY USING INDEX t_a_idx DEFERRABLE INITIALLY DEFERRED;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // An unnamed constraint is named after the index it consumes, not the conventional
  // `<table>_pkey`; the stated deferrability survives.
  assert.deepEqual(table.primaryKey, {
    name: 't_a_idx',
    columns: ['a'],
    deferrable: true,
    initiallyDeferred: true,
  });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test('canonicalizes an index name that is the conventional primary-key name', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_pkey ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD PRIMARY KEY USING INDEX t_pkey;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The consumed index's name is the conventional primary-key name, so the finalize pass
  // strips it back to unnamed.
  assert.deepEqual(table.primaryKey, { columns: ['a'] });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test('skips a USING INDEX primary key whole when the index cannot back it', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE INDEX t_a_idx ON public.t (a);`,
    `CREATE UNIQUE INDEX t_b_idx ON public.t ((b + 1));`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_pk PRIMARY KEY USING INDEX t_a_idx;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_pk PRIMARY KEY USING INDEX t_b_idx;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_missing_pk PRIMARY KEY USING INDEX t_missing;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The non-unique index stays standalone, canonicalized to unnamed; the expression index
  // imports whole, and every USING INDEX primary key that cannot consume a plain unique index
  // is skipped and named.
  assert.equal(table.primaryKey, undefined);
  assert.deepEqual(table.indexes, [
    { unique: false, columns: ['a'] },
    { name: 't_b_idx', unique: true, columns: [{ expression: '(b + 1)' }] },
  ]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
  ]);

  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /skipped primary key t_a_pk on public\.t \(USING INDEX t_a_idx\)/);
  assert.match(
    messages,
    /skipped USING INDEX t_b_idx \(expression, partial, or INCLUDE index cannot back a constraint\)/,
  );
  assert.match(messages, /skipped primary key t_missing_pk on public\.t \(USING INDEX t_missing\)/);
});

test('flags a USING INDEX primary key stated in CREATE TABLE', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx);`,
    `CREATE TABLE public.u (a integer, PRIMARY KEY USING INDEX u_idx);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const t = model.tables.find((candidate) => candidate.name === 't');
  const u = model.tables.find((candidate) => candidate.name === 'u');
  assert.ok(t, 'the first table is imported');
  assert.ok(u, 'the second table is imported');

  // PostgreSQL rejects the form at execution: the table imports without the key, and the drop is
  // a flag on the table, not a skip of the statement.
  assert.equal(t.primaryKey, undefined);
  assert.equal(u.primaryKey, undefined);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.t' },
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.u' },
  ]);
  assert.match(
    diagnostics[0]?.message ?? '',
    /dropped primary key t_pk \(USING INDEX t_a_idx; cannot use an existing index in CREATE TABLE\) from public\.t/,
  );
  assert.match(
    diagnostics[1]?.message ?? '',
    /dropped primary key \(USING INDEX u_idx; cannot use an existing index in CREATE TABLE\) from public\.u/,
  );
});

test('keeps a USING INDEX primary key unresolved when the index statement comes later', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx;`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t (a);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Resolution is in order, against the draft's indexes only: the key is skipped, and the later
  // index still imports standalone, canonicalized to unnamed.
  assert.equal(table.primaryKey, undefined);
  assert.deepEqual(table.indexes, [{ unique: true, columns: ['a'] }]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
  ]);
  assert.match(
    diagnostics[0]?.message ?? '',
    /skipped primary key t_pk on public\.t \(USING INDEX t_a_idx\)/,
  );
});

test('keeps the first USING INDEX consumer and skips later references', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx;`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk2 PRIMARY KEY USING INDEX t_a_idx;`,
    `CREATE TABLE public.u (a integer);`,
    `CREATE UNIQUE INDEX u_a_idx ON public.u USING btree (a);`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_key UNIQUE USING INDEX u_a_idx;`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_pk PRIMARY KEY USING INDEX u_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const t = model.tables.find((candidate) => candidate.name === 't');
  const u = model.tables.find((candidate) => candidate.name === 'u');
  assert.ok(t, 'the first table is imported');
  assert.ok(u, 'the second table is imported');

  // The first consumer splices the index out, so the second reference cannot resolve; a unique
  // constraint that consumed the index first keeps the primary key from doing so.
  assert.deepEqual(t.primaryKey, { name: 't_pk', columns: ['a'] });
  assert.deepEqual(t.indexes, []);
  assert.equal(u.primaryKey, undefined);
  assert.deepEqual(u.uniqueConstraints, [{ name: 'u_key', columns: ['a'] }]);
  assert.deepEqual(u.indexes, []);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.u' },
  ]);
  assert.match(
    diagnostics[0]?.message ?? '',
    /skipped primary key t_pk2 on public\.t \(USING INDEX t_a_idx\)/,
  );
  assert.match(
    diagnostics[1]?.message ?? '',
    /skipped primary key u_pk on public\.u \(USING INDEX u_a_idx\)/,
  );
});

test('flags a UNIQUE USING INDEX constraint stated in CREATE TABLE', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, CONSTRAINT t_u UNIQUE USING INDEX t_a_idx);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // PostgreSQL rejects the form at execution: the unique constraint is dropped with a flag on
  // the table, while the index it names still imports standalone (canonicalized, since
  // `t_a_idx` is the synthesized name for its structure).
  assert.deepEqual(table.uniqueConstraints, []);
  assert.deepEqual(table.indexes, [{ unique: true, columns: ['a'] }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        'dropped unique constraint t_u (USING INDEX t_a_idx; cannot use an existing index in CREATE TABLE) from public.t',
    },
  ]);
});

test('flags INCLUDE on a primary key and keeps the key', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer, CONSTRAINT t_pk PRIMARY KEY (a) INCLUDE (b));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The key imports with its representable identity; the covering columns it cannot carry are
  // named and dropped.
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['a'] });
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped INCLUDE on primary key t_pk from public.t',
    },
  ]);
});

test('flags an index comment on a consumed unique constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX public.t_a_idx IS 'backing index';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The model has no slot for the consumed index's own comment; the applied statement renames
  // the index to the constraint's name, so that is the object the flag names.
  assert.deepEqual(table.uniqueConstraints, [{ name: 't_a_unique', columns: ['a'] }]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_unique',
      message: 'dropped comment from public.t_a_unique',
    },
  ]);
});

test('flags an index comment on a consumed primary key', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX public.t_a_idx IS 'backing index';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_pk PRIMARY KEY USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The key takes the same flag as a unique constraint: no comment copied, the post-rename name.
  assert.deepEqual(table.primaryKey, { name: 't_a_pk', columns: ['a'] });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_pk',
      message: 'dropped comment from public.t_a_pk',
    },
  ]);
});

test('names the constraint when an applied consumed unique index was renamed', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_source_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX public.t_source_idx IS 'backing index';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_renamed_key UNIQUE USING INDEX t_source_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Applied consumption renames `t_source_idx` to the explicit `t_renamed_key`; the flag names
  // the name the server keeps, not the source index name, and the model carries no comment.
  assert.deepEqual(table.uniqueConstraints, [{ name: 't_renamed_key', columns: ['a'] }]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_renamed_key',
      message: 'dropped comment from public.t_renamed_key',
    },
  ]);
});

test('names the source index when a consumed unique index dedupes instead of applying', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_renamed_key UNIQUE (a);`,
    `CREATE UNIQUE INDEX t_source_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX public.t_source_idx IS 'backing index';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_renamed_key UNIQUE USING INDEX t_source_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The deduplicated statement never applies, so no rename happens: the flag names the source
  // index, which keeps `t_source_idx`. Same shape as the applied-consumption pin above.
  assert.deepEqual(table.uniqueConstraints, [{ name: 't_renamed_key', columns: ['a'] }]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_source_idx',
      message: 'dropped comment from public.t_source_idx',
    },
  ]);
});

test('flags a dropped comment when a consumed unique index dedupes onto a commented constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE (a);`,
    `COMMENT ON CONSTRAINT t_a_unique ON public.t IS 'existing';`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX t_a_idx IS 'backing';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // PostgreSQL rejects a duplicate constraint name; the importer keeps the existing constraint
  // and its comment, so the consumed index's differing comment has nowhere to land and is named.
  assert.deepEqual(table.uniqueConstraints, [
    { name: 't_a_unique', columns: ['a'], comment: 'existing' },
  ]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_idx',
      message: 'dropped comment from public.t_a_idx',
    },
  ]);
});

test('flags a dropped comment when a consumed primary key dedupes onto a commented constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_pk PRIMARY KEY (a);`,
    `COMMENT ON CONSTRAINT t_a_pk ON public.t IS 'existing';`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX t_a_idx IS 'backing';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_pk PRIMARY KEY USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The conventional `t_pkey` name is stripped by finalization, so that model carries no name to
  // assert (the issue's `{ name: 't_pkey', … }` expectation is wrong); the non-conventional
  // `t_a_pk` keeps the retained name assertable, as the unique-side pin and consumed-PK siblings
  // do. Both forms reach this `samePrimaryKey` dedupe — the whole-array diagnostic comparison
  // below separates its one comment flag from the rejection branch's additional-key flag.
  assert.deepEqual(table.primaryKey, { name: 't_a_pk', columns: ['a'], comment: 'existing' });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_idx',
      message: 'dropped comment from public.t_a_idx',
    },
  ]);
});

test('flags a dropped comment when a consumed unique index dedupes onto an uncommented constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE (a);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX t_a_idx IS 'backing';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The retained constraint has no comment to compare, so the consumed text is still dropped
  // and named rather than merged into the existing node.
  assert.deepEqual(table.uniqueConstraints, [{ name: 't_a_unique', columns: ['a'] }]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_idx',
      message: 'dropped comment from public.t_a_idx',
    },
  ]);
});

test('flags the source index when a deduped consumed comment matches the retained text', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE (a);`,
    `COMMENT ON CONSTRAINT t_a_unique ON public.t IS 'same';`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX t_a_idx IS 'same';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Nothing is copied, so the consumed index's comment is dropped even when the retained
  // constraint happens to carry the same text; the dedupe keeps the source index name.
  assert.deepEqual(table.uniqueConstraints, [
    { name: 't_a_unique', columns: ['a'], comment: 'same' },
  ]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_idx',
      message: 'dropped comment from public.t_a_idx',
    },
  ]);
});

test('flags a dropped comment when a consumed primary key is rejected as an additional key', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_pk PRIMARY KEY (a);`,
    `COMMENT ON CONSTRAINT t_a_pk ON public.t IS 'existing';`,
    `CREATE UNIQUE INDEX t_b_idx ON public.t USING btree (b);`,
    `COMMENT ON INDEX t_b_idx IS 'backing';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_pk PRIMARY KEY USING INDEX t_b_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // PostgreSQL allows one primary key; the importer keeps the first and names the rejected
  // declaration, then names its differing comment because the retained key keeps its own.
  assert.deepEqual(table.primaryKey, { name: 't_a_pk', columns: ['a'], comment: 'existing' });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped additional primary key from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_b_idx',
      message: 'dropped comment from public.t_b_idx',
    },
  ]);
});

test('flags the source index when a rejected primary key matches the retained comment', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_pk PRIMARY KEY (a);`,
    `COMMENT ON CONSTRAINT t_a_pk ON public.t IS 'same';`,
    `CREATE UNIQUE INDEX t_b_idx ON public.t USING btree (b);`,
    `COMMENT ON INDEX t_b_idx IS 'same';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_pk PRIMARY KEY USING INDEX t_b_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The rejection keeps the first key; the consumed comment is dropped regardless of the
  // retained key's text, and the rejected statement leaves the source index name in place.
  assert.deepEqual(table.primaryKey, { name: 't_a_pk', columns: ['a'], comment: 'same' });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped additional primary key from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_b_idx',
      message: 'dropped comment from public.t_b_idx',
    },
  ]);
});

test('emits no comment flag when a deduped consumed index carries no comment', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE (a);`,
    `COMMENT ON CONSTRAINT t_a_unique ON public.t IS 'existing';`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_a_unique UNIQUE USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // No consumed comment exists to lose, so the dedupe stays silent.
  assert.deepEqual(table.uniqueConstraints, [
    { name: 't_a_unique', columns: ['a'], comment: 'existing' },
  ]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics, []);
});

test('flags a comment on an index consumed by a constraint', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx;`,
    `COMMENT ON INDEX public.t_a_idx IS 'late';`,
    `CREATE TABLE public.u (a integer);`,
    `CREATE UNIQUE INDEX u_a_idx ON public.u USING btree (a);`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_a_key UNIQUE USING INDEX u_a_idx;`,
    `COMMENT ON INDEX public.u_a_idx IS 'late';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  const other = model.tables.find((candidate) => candidate.name === 'u');
  assert.ok(table && other, 'both tables are imported');

  // The index is gone by the time its comment arrives, so the comment cannot be placed; the
  // after-consumption order keeps the pre-existing flag wording for both kinds.
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['a'] });
  assert.deepEqual(other.uniqueConstraints, [{ columns: ['a'] }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_idx',
      message: 'dropped comment from public.t_a_idx',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.u_a_idx',
      message: 'dropped comment from public.u_a_idx',
    },
  ]);
});

test('flags CONCURRENTLY on consumed primary-key and unique indexes', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX CONCURRENTLY t_a_idx ON public.t USING btree (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx;`,
    `CREATE TABLE public.u (a integer);`,
    `CREATE UNIQUE INDEX CONCURRENTLY u_a_idx ON public.u USING btree (a);`,
    `ALTER TABLE ONLY public.u ADD CONSTRAINT u_key UNIQUE USING INDEX u_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  const other = model.tables.find((candidate) => candidate.name === 'u');
  assert.ok(table && other, 'both tables are imported');

  // A constraint carries no apply metadata, so each consumed concurrent index is named once
  // while the constraint itself still imports.
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['a'] });
  assert.deepEqual(other.uniqueConstraints, [{ name: 'u_key', columns: ['a'] }]);
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(other.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        'dropped CONCURRENTLY on primary key t_pk (index t_a_idx; a constraint cannot carry it) from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.u',
      message:
        'dropped CONCURRENTLY on unique constraint u_key (index u_a_idx; a constraint cannot carry it) from public.u',
    },
  ]);
});

test('flags the comment and CONCURRENTLY for a consumed commented concurrent primary key', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE UNIQUE INDEX CONCURRENTLY t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON INDEX public.t_a_idx IS 'kept';`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Two facts on one consumed index: neither the apply metadata nor the index's own comment can
  // ride on the key; both are named, the apply-metadata flag first.
  assert.deepEqual(table.primaryKey, { name: 't_pk', columns: ['a'] });
  assert.deepEqual(table.indexes, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        'dropped CONCURRENTLY on primary key t_pk (index t_a_idx; a constraint cannot carry it) from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_pk',
      message: 'dropped comment from public.t_pk',
    },
  ]);
});

test('skips a constraint whose USING INDEX is a covering index', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE UNIQUE INDEX t_a_idx ON public.t USING btree (a) INCLUDE (b);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_a_idx;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The covering index imports whole; the constraint that would consume it is skipped and
  // named, and the source index is left untouched.
  assert.equal(table.primaryKey, undefined);
  assert.deepEqual(table.indexes, [
    { name: 't_a_idx', unique: true, columns: ['a'], include: ['b'] },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t',
      message:
        'skipped USING INDEX t_a_idx (expression, partial, or INCLUDE index cannot back a constraint)',
    },
  ]);
});

test('flags an inline NOT ENFORCED attribute on a primary key', async () => {
  const dump = [`CREATE TABLE public.t (a integer PRIMARY KEY NOT ENFORCED);`].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The server rejects the placement, but the raw parser accepts it: the key imports and the
  // misplaced attribute keeps its raw parser label.
  assert.deepEqual(table.primaryKey, { columns: ['a'] });
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped CONSTR_ATTR_NOT_ENFORCED on public.t.a from public.t',
    },
  ]);
});

test('attaches SET DEFAULT, keeps existing defaults, and reports conflicts and unknowns', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer DEFAULT 1, b integer, c integer);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN b SET DEFAULT now();`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c DROP DEFAULT;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN a SET DEFAULT 2;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN missing SET DEFAULT 3;`,
    `ALTER TABLE ONLY public.other ALTER COLUMN x SET DEFAULT 4;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: false, default: '1' },
    { name: 'b', type: 'integer', notNull: false, default: 'now()' },
    { name: 'c', type: 'integer', notNull: false },
  ]);

  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t' },
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.t' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t.missing' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.other' },
  ]);
  assert.match(diagnostics[1]?.message ?? '', /conflicting DEFAULT on public\.t\.a/);
});

test('preserves type-prefixed and parenthesized SET DEFAULT expressions', async () => {
  const dump = [
    `CREATE TABLE public.t (c interval, d date, e timestamp, f integer, g integer);`,
    `ALTER TABLE public.t ALTER COLUMN c SET DEFAULT interval '1 day', ALTER COLUMN d SET DEFAULT date '2026-01-01';`,
    `ALTER TABLE ONLY public.t ALTER COLUMN e SET DEFAULT timestamp '2026-01-01 00:00:00';`,
    `ALTER TABLE ONLY public.t ALTER COLUMN f SET DEFAULT ((1 + 2)) /* keep */;`,
    `ALTER TABLE public.t ALTER COLUMN missing SET DEFAULT 1, ALTER COLUMN g SET DEFAULT 2;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(
    table.columns.map((column) => column.default),
    ["interval '1 day'", "date '2026-01-01'", "timestamp '2026-01-01 00:00:00'", '((1 + 2))', '2'],
  );

  // A skipped unknown column still consumes its keyword, so the next command attaches correctly.
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t.missing' },
  ]);
});

test('replaces a repeated CREATE TABLE wholesale', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer, legacy_id integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_legacy_fkey FOREIGN KEY (legacy_id) REFERENCES public.other(id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_legacy_key UNIQUE (legacy_id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_legacy_check CHECK (legacy_id > 0);`,
    `CREATE INDEX t_legacy_idx ON public.t (legacy_id);`,
    `CREATE TABLE public.t (id integer, name text);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The second definition wins wholesale: stale columns, primary key, foreign keys, unique
  // constraints, check constraints, and indexes are gone.
  assert.deepEqual(model, {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [
          { name: 'id', type: 'integer', notNull: false },
          { name: 'name', type: 'text', notNull: false },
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
  assert.deepEqual(diagnostics, []);
});

test('extracts spans around comments and preserves quoted text', async () => {
  const dump = [
    `CREATE TABLE public.t (a int, -- note`,
    `b text);`,
    `CREATE TABLE public.u (a int /* c */, b text);`,
    `CREATE TABLE public.v (a int DEFAULT 'x' /* , y */, b int);`,
    `CREATE TABLE public.w (a int DEFAULT 'x' -- , y`,
    `, b int);`,
    `CREATE TABLE public.x (a text DEFAULT 'a--b, c', b numeric(12, 2));`,
  ].join('\n');

  const { model } = await importDump(dump);
  const columnsOf = (name: string) => {
    const table = model.tables.find((candidate) => candidate.name === name);
    assert.ok(table, `table ${name} is imported`);
    return Object.fromEntries(table.columns.map((column) => [column.name, column]));
  };

  // Comments inside a column definition are dropped, not absorbed into the type or default.
  assert.equal(columnsOf('t').a?.type, 'int');
  assert.equal(columnsOf('t').b?.type, 'text');
  assert.equal(columnsOf('u').a?.type, 'int');
  assert.equal(columnsOf('v').a?.default, "'x'");
  assert.equal(columnsOf('w').a?.default, "'x'");
  // Comment markers inside a string literal survive verbatim.
  assert.equal(columnsOf('x').a?.default, "'a--b, c'");
  assert.equal(columnsOf('x').b?.type, 'numeric(12,2)');
});

test('imports PARTITION BY RANGE and a child PARTITION OF with a range bound', async () => {
  const dump = [
    `CREATE TABLE app.events (id bigint, happened_on date) PARTITION BY RANGE (happened_on);`,
    `CREATE TABLE app.events_2026 PARTITION OF app.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(
    model.tables.map((table) => `${table.schema}.${table.name}`),
    ['app.events', 'app.events_2026'],
  );
  assert.deepEqual(diagnostics, []);
  const parent = model.tables.find((table) => table.name === 'events');
  assert.deepEqual(parent?.partition, { strategy: 'range', key: ['happened_on'] });
  assert.deepEqual(
    parent?.columns.map((column) => column.name),
    ['id', 'happened_on'],
  );
  const child = model.tables.find((table) => table.name === 'events_2026');
  assert.deepEqual(child?.partitionOf, {
    parent: { schema: 'app', name: 'events' },
    bound: {
      kind: 'range',
      lower: [{ kind: 'literal', text: "'2026-01-01'" }],
      upper: [{ kind: 'literal', text: "'2027-01-01'" }],
    },
  });
});

test('models ATTACH PARTITION on the named child, not on the ALTER parent', async () => {
  const dump = [
    `CREATE TABLE public.parent (id integer) PARTITION BY RANGE (id);`,
    `CREATE TABLE public.child (id integer);`,
    `ALTER TABLE ONLY public.parent ATTACH PARTITION public.child FOR VALUES FROM (0) TO (10);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(
    model.tables.map((table) => `${table.schema}.${table.name}`),
    ['public.child', 'public.parent'],
  );
  assert.deepEqual(diagnostics, []);
  const parent = model.tables.find((table) => table.name === 'parent');
  assert.deepEqual(parent?.partition, { strategy: 'range', key: ['id'] });
  assert.equal(parent?.partitionOf, undefined);
  const child = model.tables.find((table) => table.name === 'child');
  assert.ok(child, 'the partition child is imported');
  assert.deepEqual(
    child.columns.map((column) => column.name),
    ['id'],
  );
  assert.deepEqual(child.partitionOf, {
    parent: { schema: 'public', name: 'parent' },
    bound: {
      kind: 'range',
      lower: [{ kind: 'literal', text: '0' }],
      upper: [{ kind: 'literal', text: '10' }],
    },
  });
});

test('imports AT_SetStatistics as a column statistics target', async () => {
  const dump = [
    `CREATE TABLE public.t (c integer);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS 500;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]?.columns, [
    { name: 'c', type: 'integer', notNull: false, statisticsTarget: 500 },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('imports SET STATISTICS -1 as an absent target', async () => {
  const dump = [
    `CREATE TABLE public.t (c integer);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS -1;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]?.columns, [{ name: 'c', type: 'integer', notNull: false }]);
  assert.deepEqual(diagnostics, []);
});

test('imports SET STATISTICS DEFAULT by resetting the target to absent', async () => {
  const dump = [
    `CREATE TABLE public.t (c integer);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS 500;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS DEFAULT;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]?.columns, [{ name: 'c', type: 'integer', notNull: false }]);
  assert.deepEqual(diagnostics, []);
});

test('imports SET STATISTICS 0 as a stated zero target', async () => {
  const dump = [
    `CREATE TABLE public.t (c integer);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS 0;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]?.columns, [
    { name: 'c', type: 'integer', notNull: false, statisticsTarget: 0 },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('skips SET STATISTICS on an unknown column, naming it', async () => {
  const dump = [
    `CREATE TABLE public.t (c integer);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN missing SET STATISTICS 500;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]?.columns, [{ name: 'c', type: 'integer', notNull: false }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t.missing',
      message: 'skipped SET STATISTICS for unknown column public.t.missing',
    },
  ]);
});

test('reports an out-of-range SET STATISTICS target as a diagnostic', async () => {
  const dump = [
    `CREATE TABLE public.t (c integer);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS 20000;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]?.columns, [{ name: 'c', type: 'integer', notNull: false }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped statistics target 20000 on public.t.c (outside 0-10000) from public.t',
    },
  ]);
});

test('flags and drops IF NOT EXISTS on a table, importing it', async () => {
  const dump = `CREATE TABLE IF NOT EXISTS public.t (a integer);`;

  const { model, diagnostics } = await importDump(dump);

  // The clause is dropped with a flag; the table still imports into the model.
  assert.deepEqual(model.tables, [
    {
      schema: 'public',
      name: 't',
      columns: [{ name: 'a', type: 'integer', notNull: false }],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped IF NOT EXISTS from public.t',
    },
  ]);
});

test('imports a plain CREATE TABLE without diagnostics', async () => {
  const dump = `CREATE TABLE public.t (a integer);`;

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(
    model.tables.map((table) => `${table.schema}.${table.name}`),
    ['public.t'],
  );
  assert.deepEqual(diagnostics, []);
});

test('flags IF NOT EXISTS on every repeated CREATE TABLE and keeps the last draft', async () => {
  const dump = [
    `CREATE TABLE IF NOT EXISTS public.t (a integer);`,
    `CREATE TABLE IF NOT EXISTS public.t (b text NOT NULL);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // Diagnostics are per statement: both clauses flag, in statement order. The repeated create
  // still replaces the draft wholesale, so only the last definition's column survives.
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped IF NOT EXISTS from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped IF NOT EXISTS from public.t',
    },
  ]);
  assert.deepEqual(model.tables, [
    {
      schema: 'public',
      name: 't',
      columns: [{ name: 'b', type: 'text', notNull: true }],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
    },
  ]);
});

test('flags IF NOT EXISTS on both a partitioned parent and its partition child', async () => {
  const dump = [
    `CREATE TABLE IF NOT EXISTS app.events (id bigint, happened_on date) PARTITION BY RANGE (happened_on);`,
    `CREATE TABLE IF NOT EXISTS app.events_2026 PARTITION OF app.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(
    model.tables.map((table) => `${table.schema}.${table.name}`),
    ['app.events', 'app.events_2026'],
  );
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.events',
      message: 'dropped IF NOT EXISTS from app.events',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.events_2026',
      message: 'dropped IF NOT EXISTS from app.events_2026',
    },
  ]);
  assert.deepEqual(model.tables[0]?.partition, { strategy: 'range', key: ['happened_on'] });
  assert.deepEqual(model.tables[1]?.partitionOf?.parent, { schema: 'app', name: 'events' });
});

test('imports LIST and HASH partition strategies and expression keys', async () => {
  const dump = [
    `CREATE TABLE public.by_region (id integer, region text) PARTITION BY LIST (region);`,
    `CREATE TABLE public.by_hash (id integer) PARTITION BY HASH (id);`,
    `CREATE TABLE public.by_expr (a integer, b integer) PARTITION BY RANGE ((a + b));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  const strategyOf = (name: string) => model.tables.find((table) => table.name === name)?.partition;
  assert.deepEqual(strategyOf('by_region'), { strategy: 'list', key: ['region'] });
  assert.deepEqual(strategyOf('by_hash'), { strategy: 'hash', key: ['id'] });
  assert.deepEqual(strategyOf('by_expr'), { strategy: 'range', key: ['a', 'b'] });
});

test('imports DEFAULT, LIST, HASH, and MINVALUE/MAXVALUE partition bounds', async () => {
  const dump = [
    `CREATE TABLE public.p (id integer, d date) PARTITION BY RANGE (d);`,
    `CREATE TABLE public.p_default PARTITION OF public.p DEFAULT;`,
    `CREATE TABLE public.l (id integer) PARTITION BY LIST (id);`,
    `CREATE TABLE public.l_values PARTITION OF public.l FOR VALUES IN (1, 2, NULL);`,
    `CREATE TABLE public.h (id integer) PARTITION BY HASH (id);`,
    `CREATE TABLE public.h_bucket PARTITION OF public.h FOR VALUES WITH (MODULUS 4, REMAINDER 1);`,
    `CREATE TABLE public.p_ends PARTITION OF public.p FOR VALUES FROM (MINVALUE) TO (MAXVALUE);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  const boundOf = (name: string) =>
    model.tables.find((table) => table.name === name)?.partitionOf?.bound;
  assert.deepEqual(boundOf('p_default'), { kind: 'default' });
  assert.deepEqual(boundOf('l_values'), {
    kind: 'list',
    values: [{ kind: 'literal', text: '1' }, { kind: 'literal', text: '2' }, { kind: 'null' }],
  });
  assert.deepEqual(boundOf('h_bucket'), { kind: 'hash', modulus: 4, remainder: 1 });
  assert.deepEqual(boundOf('p_ends'), {
    kind: 'range',
    lower: [{ kind: 'minvalue' }],
    upper: [{ kind: 'maxvalue' }],
  });
});

test('resolves an unqualified PARTITION OF parent against the importer public schema', async () => {
  const dump = [
    `CREATE TABLE parent (id integer) PARTITION BY RANGE (id);`,
    `CREATE TABLE child PARTITION OF parent FOR VALUES FROM (0) TO (10);`,
  ].join('\n');

  const { model } = await importDump(dump);

  assert.deepEqual(model.tables.find((table) => table.name === 'child')?.partitionOf, {
    parent: { schema: 'public', name: 'parent' },
    bound: {
      kind: 'range',
      lower: [{ kind: 'literal', text: '0' }],
      upper: [{ kind: 'literal', text: '10' }],
    },
  });
});

test('DETACH PARTITION clears partitionOf, and concurrent/finalize record the carrier', async () => {
  const parent = `CREATE TABLE public.p (id integer) PARTITION BY RANGE (id);`;
  const child = `CREATE TABLE public.c PARTITION OF public.p FOR VALUES FROM (0) TO (10);`;
  for (const [label, detach, mode] of [
    ['plain', `ALTER TABLE public.p DETACH PARTITION public.c;`, undefined],
    ['concurrent', `ALTER TABLE public.p DETACH PARTITION public.c CONCURRENTLY;`, 'concurrently'],
    ['finalize', `ALTER TABLE public.p DETACH PARTITION public.c FINALIZE;`, 'finalize'],
  ] as const) {
    const { model, diagnostics } = await importDump([parent, child, detach].join('\n'));
    assert.deepEqual(diagnostics, [], label);
    const detached = model.tables.find((table) => table.name === 'c');
    assert.ok(detached, label);
    assert.equal(detached?.partitionOf, undefined, label);
    if (mode === undefined) {
      assert.equal(detached?.partitionDetach, undefined, label);
    } else {
      assert.deepEqual(
        detached?.partitionDetach,
        { parent: { schema: 'public', name: 'p' }, mode },
        label,
      );
    }
  }
});

// Defensive unit test only, not end-to-end proof: `libpg-query` 18.1.5's grammar has no
// `AT_Partition` command, so the command below is synthesized with a cast. The branch in
// `import.ts` is a forward-compatibility seam; no parser fixture can reach it today.
test('defensively refuses a synthetic AT_Partition command by name with its exact detail and position', () => {
  const sql = `ALTER TABLE public.t PARTITION BY RANGE (id);`;
  const statement = {
    sql,
    start: { offset: 12, line: 3, column: 5 },
    end: { offset: 12 + sql.length, line: 3, column: 5 + sql.length },
    result: {},
  } as unknown as ParsedStatement;
  const draft = {
    schema: 'public',
    name: 't',
    columns: [],
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    exclusionConstraints: [],
    indexes: [],
    policies: [],
    exclusionBackingNames: new Set<string>(),
    privileges: [],
  } as unknown as Parameters<typeof translateAlterTableCommand>[3];
  const diagnostics = [] as unknown as Parameters<typeof translateAlterTableCommand>[5];
  translateAlterTableCommand(
    statement,
    { subtype: 'AT_Partition' } as unknown as Parameters<typeof translateAlterTableCommand>[1],
    'public.t',
    draft,
    new Map(),
    diagnostics,
    { defaultSearchFrom: 0 },
    'OBJECT_TABLE',
  );
  assert.deepEqual(draft.unsupportedForms, [
    {
      form: 'alter-partition-by',
      detail:
        'ALTER TABLE PARTITION BY on public.t is not represented yet; the table is marked unsupported',
      position: { offset: 12, line: 3, column: 5 },
    },
  ]);
  assert.equal(diagnostics.length, 1);
});

test('isolates a parse failure and imports the statements around it', async () => {
  const dump = [
    `CREATE TABLE public.before (id integer);`,
    `CREATE TABLE public.broken (id bigint UNSIGNED);`,
    `CREATE TABLE public.after (id integer);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(
    model.tables.map((table) => table.name),
    ['after', 'before'],
  );
  assert.equal(diagnostics.length, 1);
  const [diagnostic] = diagnostics;
  assert.ok(diagnostic, 'the failure is reported');
  assert.equal(diagnostic.kind, 'error');
  assert.equal(diagnostic.code, 'parse-failure');
  assert.match(diagnostic.message, /syntax error at or near "UNSIGNED"/);
  assert.deepEqual(diagnostic.position, {
    offset: dump.indexOf('UNSIGNED'),
    line: 2,
    column: 39,
  });
});

test('binds the DdlImporter seam', async () => {
  const ddl = 'CREATE TABLE public.t (id integer NOT NULL);';
  const viaSeam = await ddlImporter.import(ddl);
  const viaFunction = await importDump(ddl);
  assert.deepEqual(viaSeam, viaFunction, 'the seam binding behaves exactly like importDump');
  assert.deepEqual(viaSeam.model, {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [{ name: 'id', type: 'integer', notNull: true }],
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
});

test('models inline identity columns with effective, generation-aware options', async () => {
  const dump = [
    `CREATE TABLE public.always (id integer GENERATED ALWAYS AS IDENTITY);`,
    `CREATE TABLE public.by_default (id smallint GENERATED BY DEFAULT AS IDENTITY);`,
    `CREATE TABLE public.custom (id bigint GENERATED BY DEFAULT AS IDENTITY (START WITH 5 INCREMENT BY 2 MAXVALUE 100 CACHE 10 CYCLE));`,
    `CREATE TABLE public.explicit (id integer GENERATED ALWAYS AS IDENTITY (INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE));`,
    `CREATE TABLE public.no_bounds (id integer GENERATED ALWAYS AS IDENTITY (NO MINVALUE NO MAXVALUE));`,
    `CREATE TABLE public.descending (id bigint GENERATED ALWAYS AS IDENTITY (INCREMENT -5));`,
    `CREATE TABLE public.exact (id bigint GENERATED ALWAYS AS IDENTITY (START WITH 9007199254740993));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const identityOf = (table: string) => {
    const found = model.tables.find((candidate) => candidate.name === table);
    assert.ok(found, `table ${table} is imported`);
    return found.columns[0]?.identity;
  };

  assert.deepEqual(identityOf('always'), {
    generated: 'always',
    increment: '1',
    minValue: '1',
    maxValue: '2147483647',
    start: '1',
    cache: '1',
    cycle: false,
  });
  // BY DEFAULT keeps the mode, and the bounds come from the column's type.
  assert.deepEqual(identityOf('by_default'), {
    generated: 'by default',
    increment: '1',
    minValue: '1',
    maxValue: '32767',
    start: '1',
    cache: '1',
    cycle: false,
  });
  assert.deepEqual(identityOf('custom'), {
    generated: 'by default',
    increment: '2',
    minValue: '1',
    maxValue: '100',
    start: '5',
    cache: '10',
    cycle: true,
  });
  // Stating every engine default explicitly means the same identity as omitting them …
  assert.deepEqual(identityOf('explicit'), identityOf('always'));
  // … as does NO MINVALUE / NO MAXVALUE.
  assert.deepEqual(identityOf('no_bounds'), identityOf('always'));
  // Descending defaults invert: START is the maximum, the minimum is the type's.
  assert.deepEqual(identityOf('descending'), {
    generated: 'always',
    increment: '-5',
    minValue: '-9223372036854775808',
    maxValue: '-1',
    start: '-1',
    cache: '1',
    cycle: false,
  });
  // A 64-bit option value survives exactly, never through a JavaScript number.
  assert.equal(identityOf('exact')?.start, '9007199254740993');
  assert.equal(Number(identityOf('exact')?.start), 9007199254740992);

  // Identity implies NOT NULL even when the column is not declared so.
  const always = model.tables.find((candidate) => candidate.name === 'always');
  assert.equal(always?.columns[0]?.notNull, true);
  assert.deepEqual(diagnostics, []);
});

test('resolves identity sequence names against the table schema', async () => {
  const dump = [
    `CREATE TABLE public.unqualified (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME unqualified_id_seq));`,
    `CREATE TABLE app.unqualified (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME app_unqualified_id_seq));`,
    `CREATE TABLE public.same (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME public.same_id_seq));`,
    `CREATE TABLE app.other (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME app.other_id_seq));`,
    `CREATE TABLE public.cross (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME app.cross_id_seq));`,
    `CREATE TABLE public.renamed (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME renamed_id_seq));`,
    `ALTER TABLE public.renamed ALTER COLUMN id SET SEQUENCE NAME app.renamed_id_seq;`,
    `CREATE TABLE public.malformed (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME a.b.c));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const sequenceNameOf = (table: string, schema = 'public') =>
    model.tables.find((candidate) => candidate.schema === schema && candidate.name === table)
      ?.columns[0]?.identity?.sequenceName;

  // An unqualified name resolves to the table's schema, like OWNED BY resolves its table.
  assert.deepEqual(sequenceNameOf('unqualified'), {
    schema: 'public',
    name: 'unqualified_id_seq',
  });
  assert.deepEqual(sequenceNameOf('unqualified', 'app'), {
    schema: 'app',
    name: 'app_unqualified_id_seq',
  });
  assert.deepEqual(sequenceNameOf('same'), { schema: 'public', name: 'same_id_seq' });
  assert.deepEqual(sequenceNameOf('other', 'app'), { schema: 'app', name: 'other_id_seq' });
  // A cross-schema name is flagged by name, and the identity is modeled without one — for a
  // later SET SEQUENCE NAME too, which replaces the name the CREATE TABLE stated.
  assert.equal(sequenceNameOf('cross'), undefined);
  assert.equal(sequenceNameOf('renamed'), undefined);
  // A name with an unusable shape is flagged the same way.
  assert.equal(sequenceNameOf('malformed'), undefined);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.cross' },
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.renamed' },
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.malformed' },
  ]);
  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(
    messages,
    /cross-schema identity sequence name app\.cross_id_seq on public\.cross\.id/,
  );
  assert.match(
    messages,
    /cross-schema identity sequence name app\.renamed_id_seq on public\.renamed\.id/,
  );
  assert.match(messages, /identity sequence name a\.b\.c on public\.malformed\.id/);
});

test('flags identity options the model cannot carry, and non-integer identity types', async () => {
  const dump = [
    `CREATE TABLE public.options (id integer GENERATED ALWAYS AS IDENTITY (AS bigint OWNED BY public.options.id RESTART 5 LOGGED));`,
    `CREATE TABLE public.unlogged (id integer GENERATED BY DEFAULT AS IDENTITY (UNLOGGED CACHE 2));`,
    `CREATE TABLE public.textual (id text GENERATED ALWAYS AS IDENTITY);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // AS, OWNED BY, RESTART, and LOGGED are dropped by name; the identity still imports.
  const options = model.tables.find((table) => table.name === 'options');
  assert.deepEqual(options?.columns[0]?.identity, {
    generated: 'always',
    increment: '1',
    minValue: '1',
    maxValue: '2147483647',
    start: '1',
    cache: '1',
    cycle: false,
  });
  // UNLOGGED is flagged; the CACHE next to it still applies.
  const unlogged = model.tables.find((table) => table.name === 'unlogged');
  assert.equal(unlogged?.columns[0]?.identity?.cache, '2');

  // A non-integer identity column is flagged and never modeled; NOT NULL still holds.
  const textual = model.tables.find((table) => table.name === 'textual');
  assert.equal(textual?.columns[0]?.identity, undefined);
  assert.equal(textual?.columns[0]?.notNull, true);

  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /identity option AS on public\.options\.id/);
  assert.match(messages, /identity option OWNED BY on public\.options\.id/);
  assert.match(messages, /identity option RESTART on public\.options\.id/);
  assert.match(messages, /identity option LOGGED on public\.options\.id/);
  assert.match(messages, /identity option UNLOGGED on public\.unlogged\.id/);
  assert.match(
    messages,
    /identity semantics \(identity column type must be smallint, integer, or bigint\) on public\.textual\.id/,
  );
  assert.equal(diagnostics.filter((diagnostic) => diagnostic.kind === 'flag').length, 6);
});

test('applies ADD GENERATED and SET identity clauses per clause', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer NOT NULL);`,
    `ALTER TABLE public.t ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME t_id_seq START WITH 7);`,
    `ALTER TABLE public.t ALTER COLUMN id SET GENERATED ALWAYS SET INCREMENT BY 2 SET START WITH 10 SET CACHE 5 SET CYCLE;`,
    `CREATE TABLE public.u (id integer NOT NULL);`,
    `ALTER TABLE public.u ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;`,
    `ALTER TABLE public.u ALTER COLUMN id SET GENERATED BY DEFAULT;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  // Every clause applies on top of the descriptor ADD GENERATED left; the year-one options
  // that no clause restates stay effective.
  assert.deepEqual(table.columns, [
    {
      name: 'id',
      type: 'integer',
      notNull: true,
      identity: {
        generated: 'always',
        sequenceName: { schema: 'public', name: 't_id_seq' },
        increment: '2',
        minValue: '1',
        maxValue: '2147483647',
        start: '10',
        cache: '5',
        cycle: true,
      },
    },
  ]);
  // SET GENERATED flips the mode in both directions.
  const flipped = model.tables.find((candidate) => candidate.name === 'u');
  assert.equal(flipped?.columns[0]?.identity?.generated, 'by default');
  assert.deepEqual(diagnostics, []);
});

test('resets identity bounds with SET NO MINVALUE / SET NO MAXVALUE', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer GENERATED ALWAYS AS IDENTITY (MAXVALUE 100 START 10));`,
    `ALTER TABLE public.t ALTER COLUMN id SET INCREMENT -1;`,
    `ALTER TABLE public.t ALTER COLUMN id SET NO MINVALUE SET NO MAXVALUE;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  // The resets resolve against the direction at the end of the clause list: descending.
  assert.deepEqual(table.columns[0]?.identity, {
    generated: 'always',
    increment: '-1',
    minValue: '-2147483648',
    maxValue: '-1',
    start: '10',
    cache: '1',
    cycle: false,
  });
  assert.deepEqual(diagnostics, []);
});

test('flags RESTART identity state and applies DROP IDENTITY, keeping NOT NULL', async () => {
  const dump = [
    `CREATE TABLE public.t (id bigint GENERATED ALWAYS AS IDENTITY);`,
    `ALTER TABLE public.t ALTER COLUMN id RESTART WITH 50;`,
    `ALTER TABLE public.t ALTER COLUMN id DROP IDENTITY;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(table.columns, [{ name: 'id', type: 'bigint', notNull: true }]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.t' },
  ]);
  assert.match(diagnostics[0]?.message ?? '', /identity option RESTART on public\.t\.id/);
});

test('skips identity actions on columns that are not modeled identities', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer, note text);`,
    `ALTER TABLE public.t ALTER COLUMN id SET GENERATED ALWAYS;`,
    `ALTER TABLE public.t ALTER COLUMN note DROP IDENTITY;`,
    `ALTER TABLE public.t ALTER COLUMN missing RESTART WITH 5;`,
    `ALTER TABLE public.other ALTER COLUMN x SET GENERATED ALWAYS;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The table is untouched: no identity appears where the ALTERs could not attach one.
  assert.deepEqual(
    model.tables[0]?.columns.map((column) => column.identity),
    [undefined, undefined],
  );
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t.id' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t.note' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.t.missing' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.other' },
  ]);
  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /identity change on public\.t\.id \(column is not an identity column\)/);
  assert.match(messages, /identity change on public\.t\.note \(column is not an identity column\)/);
  assert.match(messages, /identity change for unknown column public\.t\.missing/);
  assert.match(messages, /ALTER TABLE public\.other \(table not imported\)/);
});

test('imports ADD COLUMN with inline identity', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer NOT NULL);`,
    `ALTER TABLE public.t ADD COLUMN counter bigint GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME t_counter_seq START WITH 3);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(table.columns, [
    { name: 'id', type: 'integer', notNull: true },
    {
      name: 'counter',
      type: 'bigint',
      notNull: true,
      identity: {
        generated: 'by default',
        sequenceName: { schema: 'public', name: 't_counter_seq' },
        increment: '1',
        minValue: '1',
        maxValue: '9223372036854775807',
        start: '3',
        cache: '1',
        cycle: false,
      },
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('imports sequences with effective values, in both directions', async () => {
  const dump = [
    `CREATE SEQUENCE public.plain;`,
    `CREATE SEQUENCE app.custom AS smallint INCREMENT 3 MINVALUE 0 MAXVALUE 100 START 10 CACHE 7 CYCLE;`,
    `CREATE SEQUENCE public.desc INCREMENT -5;`,
    `CREATE SEQUENCE public.big MAXVALUE 9223372036854775807 START 9007199254740993;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [
    sequence(
      'custom',
      {
        dataType: 'smallint',
        increment: '3',
        minValue: '0',
        maxValue: '100',
        start: '10',
        cache: '7',
        cycle: true,
      },
      'app',
    ),
    sequence('big', { start: '9007199254740993' }),
    sequence('desc', {
      increment: '-5',
      minValue: '-9223372036854775808',
      maxValue: '-1',
      start: '-1',
    }),
    sequence('plain'),
  ]);
  assert.deepEqual(diagnostics, []);
});

test('imports 64-bit sequence values exactly, never through a number', async () => {
  const dump = `CREATE SEQUENCE public.s MAXVALUE 9223372036854775807 START 9007199254740993;`;

  const { model } = await importDump(dump);
  const imported = model.sequences[0]!;

  assert.equal(imported.maxValue, '9223372036854775807');
  assert.equal(imported.start, '9007199254740993');
  // A JavaScript number would have rounded the start value down.
  assert.equal(Number(imported.start), 9007199254740992);
});

test('attaches separate OWNED BY options, NONE, and unqualified table names', async () => {
  const dump = [
    `CREATE TABLE public.t (id bigint NOT NULL, x bigint);`,
    `CREATE SEQUENCE public.t_id_seq AS integer START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;`,
    `ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id;`,
    `CREATE SEQUENCE public.attached;`,
    `ALTER SEQUENCE public.attached OWNED BY public.t.x;`,
    `CREATE SEQUENCE public.detached;`,
    `ALTER SEQUENCE public.detached OWNED BY public.t.x;`,
    `ALTER SEQUENCE public.detached OWNED BY NONE;`,
    `CREATE SEQUENCE public.unqualified;`,
    `ALTER SEQUENCE public.unqualified OWNED BY t.x;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const byName = new Map(model.sequences.map((entry) => [entry.name, entry]));

  assert.deepEqual(byName.get('t_id_seq')?.ownedBy, {
    table: { schema: 'public', name: 't' },
    column: 'id',
  });
  assert.deepEqual(byName.get('attached')?.ownedBy, {
    table: { schema: 'public', name: 't' },
    column: 'x',
  });
  assert.equal('ownedBy' in (byName.get('detached') ?? {}), false);
  assert.deepEqual(byName.get('unqualified')?.ownedBy, {
    table: { schema: 'public', name: 't' },
    column: 'x',
  });
  // The `AS integer` bounds are the effective ones.
  assert.equal(byName.get('t_id_seq')?.maxValue, '2147483647');
  assert.deepEqual(diagnostics, []);

  // An unqualified owner resolves against the final tables, not a hardcoded `public`: a
  // same-named table in the one importable schema is the owner.
  const nonPublic = await importDump(
    [
      `CREATE TABLE app.t (id bigint, x bigint);`,
      `CREATE SEQUENCE s;`,
      `ALTER SEQUENCE s OWNED BY t.x;`,
    ].join('\n'),
  );
  assert.deepEqual(nonPublic.model.sequences, [
    sequence('s', { ownedBy: { table: { schema: 'app', name: 't' }, column: 'x' } }),
  ]);
  assert.deepEqual(nonPublic.diagnostics, []);

  // Two importable tables with that name make the unqualified owner unresolvable: the sequence
  // is dropped with exactly one skip naming the written owner.
  const ambiguous = await importDump(
    [
      `CREATE TABLE public.t (id bigint, x bigint);`,
      `CREATE TABLE app.t (id bigint, x bigint);`,
      `CREATE SEQUENCE s;`,
      `ALTER SEQUENCE s OWNED BY t.x;`,
    ].join('\n'),
  );
  assert.deepEqual(ambiguous.model.sequences, []);
  assert.deepEqual(ambiguous.diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.s',
      message:
        'skipped sequence public.s has an unresolvable unqualified owner t.x; it is not represented',
    },
  ]);
});

test('applies ALTER SEQUENCE options as the engine does, not in source order', async () => {
  const dump = [
    // NO MINVALUE / NO MAXVALUE resolve against the type and the direction at that point.
    `CREATE SEQUENCE public.desc INCREMENT -1;`,
    `ALTER SEQUENCE public.desc AS integer;`,
    `ALTER SEQUENCE public.desc AS bigint;`,
    `ALTER SEQUENCE public.desc MINVALUE -100 MAXVALUE 100;`,
    `ALTER SEQUENCE public.desc NO MINVALUE NO MAXVALUE;`,
    // Clauses in a scrambled source order still apply in the engine's fixed order.
    `CREATE SEQUENCE public.scrambled;`,
    `ALTER SEQUENCE public.scrambled CACHE 5 INCREMENT 2 NO MAXVALUE NO MINVALUE START 3 CYCLE;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const byName = new Map(model.sequences.map((entry) => [entry.name, entry]));

  // AS bigint after AS integer converts the integer bounds back to bigint's.
  assert.deepEqual(byName.get('desc'), {
    schema: 'public',
    name: 'desc',
    dataType: 'bigint',
    increment: '-1',
    minValue: '-9223372036854775808',
    maxValue: '-1',
    start: '-1',
    cache: '1',
    cycle: false,
  });
  // Increment is applied before the NO MAXVALUE/NO MINVALUE resets.
  assert.deepEqual(byName.get('scrambled'), {
    schema: 'public',
    name: 'scrambled',
    dataType: 'bigint',
    increment: '2',
    minValue: '1',
    maxValue: '9223372036854775807',
    start: '3',
    cache: '5',
    cycle: true,
  });
  assert.deepEqual(diagnostics, []);
});

test('AS type converts old-type-default bounds and lets NO MINVALUE/NO MAXVALUE force them', async () => {
  const dump = [
    // Old max is the bigint maximum, so `AS integer` converts it; the explicit NO MAXVALUE
    // then takes the new type's maximum rather than the descending default of -1.
    `CREATE SEQUENCE public.resetmax INCREMENT -1 MAXVALUE 9223372036854775807 START -1;`,
    `ALTER SEQUENCE public.resetmax AS integer NO MAXVALUE;`,
    // Old min is the bigint minimum; NO MINVALUE takes the new type's minimum, not 1.
    `CREATE SEQUENCE public.resetmin MINVALUE -9223372036854775808 START 1;`,
    `ALTER SEQUENCE public.resetmin AS integer NO MINVALUE;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const byName = new Map(model.sequences.map((entry) => [entry.name, entry]));

  assert.equal(byName.get('resetmax')?.dataType, 'integer');
  assert.equal(byName.get('resetmax')?.maxValue, '2147483647');
  assert.equal(byName.get('resetmax')?.minValue, '-2147483648');
  assert.equal(byName.get('resetmin')?.dataType, 'integer');
  assert.equal(byName.get('resetmin')?.minValue, '-2147483648');
  assert.equal(byName.get('resetmin')?.maxValue, '2147483647');
  assert.deepEqual(diagnostics, []);
});

test('flags unlogged and temporary sequence persistence', async () => {
  const dump = [`CREATE UNLOGGED SEQUENCE public.u;`, `CREATE TEMPORARY SEQUENCE t;`].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The sequence still imports; only its persistence is dropped, exactly like a table's.
  assert.deepEqual(model.sequences, [sequence('t'), sequence('u')]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.u' },
    { kind: 'flag', code: 'unsupported-attribute', object: 'public.t' },
  ]);
  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /dropped unlogged-sequence persistence from public\.u/);
  assert.match(messages, /dropped temporary-sequence persistence from public\.t/);
});

test('names an ALTER SEQUENCE persistence change readably when skipping it', async () => {
  const dump = [
    `CREATE SEQUENCE public.s;`,
    `ALTER SEQUENCE public.s SET LOGGED;`,
    `ALTER SEQUENCE public.s SET UNLOGGED;`,
  ].join('\n');

  const { diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
  ]);
  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.equal(messages.match(/ALTER SEQUENCE public\.s/g)?.length, 2);
  assert.doesNotMatch(messages, /OBJECT_SEQUENCE/);
});

test('replaces a repeated CREATE SEQUENCE wholesale', async () => {
  const dump = [`CREATE SEQUENCE public.s AS smallint CYCLE;`, `CREATE SEQUENCE public.s;`].join(
    '\n',
  );

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [sequence('s')]);
  assert.deepEqual(diagnostics, []);
});

test('flags and drops IF NOT EXISTS on a sequence, importing it', async () => {
  const dump = `CREATE UNLOGGED SEQUENCE IF NOT EXISTS public.s;`;

  const { model, diagnostics } = await importDump(dump);

  // The sequence still imports, as a plain one; an unlogged sequence carries both findings, so
  // their order pins the clause after the persistence flag.
  assert.deepEqual(model.sequences, [sequence('s')]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.s',
      message: 'dropped unlogged-sequence persistence from public.s',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.s',
      message: 'dropped IF NOT EXISTS from public.s',
    },
  ]);
});

test('imports a plain CREATE SEQUENCE without diagnostics', async () => {
  const dump = `CREATE SEQUENCE public.s;`;

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [sequence('s')]);
  assert.deepEqual(diagnostics, []);
});

test('reports only the last repeated CREATE SEQUENCE clause and keeps the last draft', async () => {
  const clause = {
    kind: 'flag',
    code: 'unsupported-attribute',
    object: 'public.s',
    message: 'dropped IF NOT EXISTS from public.s',
  };
  const last = sequence('s', { dataType: 'integer', maxValue: '2147483647' });

  // clause → clause: the findings buffer is replaced, so one flag for the last statement.
  const both = await importDump(
    [
      `CREATE SEQUENCE IF NOT EXISTS public.s AS smallint CYCLE;`,
      `CREATE SEQUENCE IF NOT EXISTS public.s AS integer;`,
    ].join('\n'),
  );
  assert.deepEqual(both.model.sequences, [last]);
  assert.deepEqual(both.diagnostics.map(describeDiagnostic), [clause]);

  // clause → plain: the replacement clears the earlier flag.
  const cleared = await importDump(
    [
      `CREATE SEQUENCE IF NOT EXISTS public.s AS smallint;`,
      `CREATE SEQUENCE public.s AS integer;`,
    ].join('\n'),
  );
  assert.deepEqual(cleared.model.sequences, [last]);
  assert.deepEqual(cleared.diagnostics, []);

  // plain → clause: only the last statement's clause flags.
  const flagged = await importDump(
    [
      `CREATE SEQUENCE public.s AS smallint;`,
      `CREATE SEQUENCE IF NOT EXISTS public.s AS integer;`,
    ].join('\n'),
  );
  assert.deepEqual(flagged.model.sequences, [last]);
  assert.deepEqual(flagged.diagnostics.map(describeDiagnostic), [clause]);

  // An ALTER skip rides the same buffer: a repeated CREATE replaces the draft and its skips.
  const afterAlter = await importDump(
    [
      `CREATE SEQUENCE public.s;`,
      `ALTER SEQUENCE public.s RESTART WITH 5;`,
      `CREATE SEQUENCE public.s;`,
    ].join('\n'),
  );
  assert.deepEqual(afterAlter.model.sequences, [sequence('s')]);
  assert.deepEqual(afterAlter.diagnostics, []);
});

test('drops an IF NOT EXISTS sequence flag with a sequence dropped by owner reconciliation', async () => {
  const dump = [
    `CREATE TABLE public.kept (id bigint);`,
    `CREATE SEQUENCE IF NOT EXISTS public.s;`,
    `ALTER SEQUENCE public.s OWNED BY public.kept.missing;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The findings buffer is discarded with the dropped sequence: only the owner skip remains.
  assert.deepEqual(model.sequences, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.s',
      message:
        'skipped sequence public.s belongs to unread column public.kept.missing; it is not represented',
    },
  ]);

  // An ALTER statement-level skip is buffered too: an owner-dropped sequence reports only its
  // own skip, not an orphan ALTER finding.
  const dropped = await importDump(
    [
      `CREATE SEQUENCE public.s;`,
      `ALTER SEQUENCE public.s RESTART WITH 5;`,
      `CREATE TABLE public.kept (id bigint);`,
      `ALTER SEQUENCE public.s OWNED BY public.kept.missing;`,
    ].join('\n'),
  );
  assert.deepEqual(dropped.model.sequences, []);
  assert.deepEqual(dropped.diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.s',
      message:
        'skipped sequence public.s belongs to unread column public.kept.missing; it is not represented',
    },
  ]);
});

test('reports only the unsupported-option skip when IF NOT EXISTS is also present', async () => {
  const dump = `CREATE SEQUENCE IF NOT EXISTS public.bad AS numeric;`;

  const { model, diagnostics } = await importDump(dump);

  // The option gate returns before the clause is read, so the clause is moot.
  assert.deepEqual(model.sequences, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.bad',
      message: 'skipped CREATE SEQUENCE public.bad (unsupported data type)',
    },
  ]);
});

test('skips sequence state, missing sequences, and unmapped options by name', async () => {
  const dump = [
    `CREATE SEQUENCE public.s;`,
    `ALTER SEQUENCE public.missing INCREMENT 2;`,
    `ALTER SEQUENCE public.s RESTART WITH 5;`,
    `ALTER SEQUENCE public.s INCREMENT 2 RESTART;`,
    `ALTER SEQUENCE public.s RENAME TO s2;`,
    `ALTER SEQUENCE public.s SET SCHEMA app;`,
    `DROP SEQUENCE public.s;`,
    `SELECT pg_catalog.setval('public.s', 1, false);`,
    `CREATE SEQUENCE public.bad AS numeric;`,
    `CREATE SEQUENCE public.fractional CACHE 1.5;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The RESTART options are state and stay skipped; the increment still applies.
  assert.deepEqual(model.sequences, [sequence('s', { increment: '2' })]);
  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.missing' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.bad' },
    { kind: 'skip', code: 'unsupported-statement', object: 'public.fractional' },
  ]);

  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /ALTER SEQUENCE public\.missing \(sequence not imported\)/);
  assert.match(messages, /ALTER SEQUENCE public\.s \(RESTART\)/);
  assert.match(messages, /ALTER SEQUENCE public\.s RENAME/);
  assert.match(messages, /ALTER SEQUENCE public\.s SET SCHEMA/);
  assert.match(messages, /DROP SEQUENCE public\.s/);
  assert.match(messages, /CREATE SEQUENCE public\.bad \(unsupported data type\)/);
  assert.match(messages, /CREATE SEQUENCE public\.fractional \(non-integer cache\)/);
  assert.match(messages, /SELECT setval\('public\.s', 1, false\)/);
});

/**
 * One dump with an owner for every unread shape the import must recognize: an absent table, a
 * partitioned parent, a partition child, a view, a missing column, and a skipped
 * `CREATE TABLE AS`; plus one dropped unlogged and one dropped temporary sequence, so each
 * deferred persistence flag is discriminated, and one kept sequence.
 */
const MIXED_OWNER_DUMP = [
  `CREATE TABLE public.kept (id bigint);`,
  `CREATE SEQUENCE public.absent_owner_seq OWNED BY public.absent.id;`,
  `ALTER SEQUENCE public.absent_owner_seq OWNED BY public.absent.id;`,
  `CREATE TABLE public.parted (id bigint, happened_on date) PARTITION BY RANGE (happened_on);`,
  `CREATE TABLE public.parted_2026 PARTITION OF public.parted FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`,
  `CREATE SEQUENCE public.child_seq;`,
  `ALTER SEQUENCE public.child_seq OWNED BY public.parted_2026.id;`,
  `CREATE VIEW public.v AS SELECT 1;`,
  `CREATE SEQUENCE public.view_seq;`,
  `ALTER SEQUENCE public.view_seq OWNED BY public.v.id;`,
  `CREATE SEQUENCE public.parent_seq;`,
  `ALTER SEQUENCE public.parent_seq OWNED BY public.parted.id;`,
  `CREATE SEQUENCE public.column_seq;`,
  `ALTER SEQUENCE public.column_seq OWNED BY public.kept.missing;`,
  `CREATE TABLE public.ctas AS SELECT 1 AS id;`,
  `CREATE SEQUENCE public.ctas_seq;`,
  `ALTER SEQUENCE public.ctas_seq OWNED BY public.ctas.id;`,
  `CREATE UNLOGGED SEQUENCE public.dropped_unlogged;`,
  `ALTER SEQUENCE public.dropped_unlogged OWNED BY public.absent.id;`,
  `CREATE TEMPORARY SEQUENCE public.dropped_temporary;`,
  `ALTER SEQUENCE public.dropped_temporary OWNED BY public.absent.id;`,
  `CREATE SEQUENCE public.kept_seq;`,
  `ALTER SEQUENCE public.kept_seq OWNED BY public.kept.id;`,
].join('\n');

test('skips sequences whose owners are not in the imported model, in source order', async () => {
  const at = (statement: string, line: number) => ({
    offset: MIXED_OWNER_DUMP.indexOf(statement),
    line,
    column: 1,
  });

  const { model, diagnostics } = await importDump(MIXED_OWNER_DUMP);

  assert.deepEqual(model.sequences, [
    sequence('kept_seq', {
      ownedBy: { table: { schema: 'public', name: 'kept' }, column: 'id' },
    }),
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => ({
      ...describeDiagnostic(diagnostic),
      position: diagnostic.position,
    })),
    [
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.absent_owner_seq',
        message:
          'skipped sequence public.absent_owner_seq belongs to unread relation public.absent; it is not represented',
        position: at(`ALTER SEQUENCE public.absent_owner_seq OWNED BY public.absent.id;`, 3),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.child_seq',
        message:
          'skipped sequence public.child_seq belongs to unread column public.parted_2026.id; it is not represented',
        position: at(`ALTER SEQUENCE public.child_seq OWNED BY public.parted_2026.id;`, 7),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.view_seq',
        message:
          'skipped sequence public.view_seq belongs to unread relation public.v; it is not represented',
        position: at(`ALTER SEQUENCE public.view_seq OWNED BY public.v.id;`, 10),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.parent_seq',
        message:
          'skipped sequence public.parent_seq belongs to unread relation public.parted; it is not represented',
        position: at(`ALTER SEQUENCE public.parent_seq OWNED BY public.parted.id;`, 12),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.column_seq',
        message:
          'skipped sequence public.column_seq belongs to unread column public.kept.missing; it is not represented',
        position: at(`ALTER SEQUENCE public.column_seq OWNED BY public.kept.missing;`, 14),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.ctas',
        message: 'skipped CREATE TABLE AS public.ctas',
        position: at(`CREATE TABLE public.ctas AS SELECT 1 AS id;`, 15),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.ctas_seq',
        message:
          'skipped sequence public.ctas_seq belongs to unread relation public.ctas; it is not represented',
        position: at(`ALTER SEQUENCE public.ctas_seq OWNED BY public.ctas.id;`, 17),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.dropped_unlogged',
        message:
          'skipped sequence public.dropped_unlogged belongs to unread relation public.absent; it is not represented',
        position: at(`ALTER SEQUENCE public.dropped_unlogged OWNED BY public.absent.id;`, 19),
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.dropped_temporary',
        message:
          'skipped sequence public.dropped_temporary belongs to unread relation public.absent; it is not represented',
        position: at(`ALTER SEQUENCE public.dropped_temporary OWNED BY public.absent.id;`, 21),
      },
    ],
  );
});

test('keeps a sequence whose owner table appears later in the dump', async () => {
  const dump = [
    // The owner is set before its table exists; the post-pass judges final state, so it survives.
    `CREATE SEQUENCE public.early;`,
    `ALTER SEQUENCE public.early OWNED BY public.t.id;`,
    `CREATE SEQUENCE public.s;`,
    `CREATE TABLE public.t (id bigint);`,
    `ALTER SEQUENCE public.s OWNED BY public.t.id;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [
    sequence('early', { ownedBy: { table: { schema: 'public', name: 't' }, column: 'id' } }),
    sequence('s', { ownedBy: { table: { schema: 'public', name: 't' }, column: 'id' } }),
  ]);
  assert.deepEqual(diagnostics, []);
});

test('keeps a sequence whose owner column is added after the OWNED BY statement', async () => {
  const dump = [
    `CREATE TABLE public.t (id bigint);`,
    `CREATE SEQUENCE public.s;`,
    `ALTER SEQUENCE public.s OWNED BY public.t.added;`,
    `ALTER TABLE public.t ADD COLUMN added bigint;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [
    sequence('s', { ownedBy: { table: { schema: 'public', name: 't' }, column: 'added' } }),
  ]);
  assert.deepEqual(diagnostics, []);
});

test('OWNED BY NONE clears an earlier unread owner and keeps the sequence', async () => {
  const dump = [
    `CREATE SEQUENCE public.s;`,
    `ALTER SEQUENCE public.s OWNED BY public.absent.id;`,
    `ALTER SEQUENCE public.s OWNED BY NONE;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [sequence('s')]);
  assert.equal(model.sequences[0]?.ownedBy, undefined);
  assert.deepEqual(diagnostics, []);

  // An unresolved unqualified owner cleared by a later NONE must not re-bind at reconcile.
  const cleared = await importDump(
    [`CREATE SEQUENCE s OWNED BY t.x;`, `ALTER SEQUENCE s OWNED BY NONE;`].join('\n'),
  );
  assert.deepEqual(cleared.model.sequences, [sequence('s')]);
  assert.equal(cleared.model.sequences[0]?.ownedBy, undefined);
  assert.deepEqual(cleared.diagnostics, []);
});

test('validates inline OWNED BY and keeps a resolvable inline owner', async () => {
  const dump = [
    `CREATE SEQUENCE public.unread OWNED BY public.absent.id;`,
    `CREATE TABLE public.t (id bigint);`,
    `CREATE SEQUENCE public.kept OWNED BY public.t.id;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [
    sequence('kept', { ownedBy: { table: { schema: 'public', name: 't' }, column: 'id' } }),
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => ({
      ...describeDiagnostic(diagnostic),
      position: diagnostic.position,
    })),
    [
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.unread',
        message:
          'skipped sequence public.unread belongs to unread relation public.absent; it is not represented',
        position: { offset: 0, line: 1, column: 1 },
      },
    ],
  );
});

test('a re-created partition parent loses its partition and its sequence survives', async () => {
  const dump = [
    `CREATE TABLE public.p (a bigint) PARTITION BY RANGE (a);`,
    `CREATE TABLE public.p (a bigint);`,
    `CREATE SEQUENCE public.s;`,
    `ALTER SEQUENCE public.s OWNED BY public.p.a;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.sequences, [
    sequence('s', { ownedBy: { table: { schema: 'public', name: 'p' }, column: 'a' } }),
  ]);
  assert.deepEqual(diagnostics, []);
  assert.equal(model.tables[0]?.partition, undefined);
});

test('never plans an ownership attach to a relation the model does not carry', async () => {
  const { model } = await importDump(MIXED_OWNER_DUMP);

  const tables = new Map(
    model.tables.map((table) => [`${table.schema}\u0000${table.name}`, table]),
  );
  for (const entry of model.sequences) {
    const owner = entry.ownedBy;
    if (owner === undefined) continue;
    const table = tables.get(`${owner.table.schema}\u0000${owner.table.name}`);
    assert.ok(
      table,
      `${entry.name} owns ${owner.table.schema}.${owner.table.name}, which is modeled`,
    );
    assert.ok(
      table.columns.some((column) => column.name === owner.column),
      `${entry.name} owns ${owner.table.schema}.${owner.table.name}.${owner.column}, which is modeled`,
    );
  }

  const emptyModel: Model = { tables: [], sequences: [], views: [], extensions: [] };
  const attached = plan(emptyModel, model).steps.filter((step) => step.kind === 'alter-sequence');
  assert.ok(attached.length > 0, 'the kept sequence contributes an ownership attach');
  for (const step of attached) {
    for (const field of step.fields) {
      if (field.field !== 'ownedBy') continue;
      const owner = field.after ?? field.before;
      assert.ok(
        owner === undefined || tables.has(`${owner.table.schema}\u0000${owner.table.name}`),
        `no alter-sequence step names an absent owner relation`,
      );
    }
  }
});

test('names a setval call and keeps non-setval or non-literal select generic', async () => {
  const dump = [
    `SELECT setval('public.s', 1, false);`,
    `SELECT setval('public.' || 's', 1, false);`,
    `SELECT nextval('public.s');`,
  ].join('\n');

  const { diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics.map(summarize), [
    { kind: 'skip', code: 'unsupported-statement', object: 'public.s' },
    { kind: 'skip', code: 'unsupported-statement', object: 'SELECT' },
    { kind: 'skip', code: 'unsupported-statement', object: 'SELECT' },
  ]);
  const messages = diagnostics.map((diagnostic) => diagnostic.message);
  assert.equal(messages[0], "skipped SELECT setval('public.s', 1, false)");
  assert.deepEqual(messages.slice(1), ['skipped SELECT statement', 'skipped SELECT statement']);
});

test('reads inline collations as written, whitespace-normalized', async () => {
  const dump = [
    `CREATE TABLE public.t (`,
    `    a text COLLATE pg_catalog."C",`,
    `    b text COLLATE probe77."User_C" DEFAULT 'x',`,
    `    c text DEFAULT 'y'::text COLLATE "C",`,
    `    d text   COLLATE   pg_catalog."C"   NOT NULL,`,
    `    e text COLLATE c_lower /* the default */,`,
    `    f text COLLATE "My Schema"."Coll"`,
    `);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const t = model.tables[0];
  assert.ok(t !== undefined, 'the table imports');
  // Every spelling reads as written: qualified, quoted, mixed-case, and the dump's
  // DEFAULT-before-COLLATE order; whitespace runs collapse and comments drop.
  assert.deepEqual(
    t.columns.map((column) => column.collation),
    [
      'pg_catalog."C"',
      'probe77."User_C"',
      '"C"',
      'pg_catalog."C"',
      'c_lower',
      '"My Schema"."Coll"',
    ],
  );
  assert.deepEqual(diagnostics, []);
  // Boundaries hold in both orders: the DEFAULT and NOT NULL beside a COLLATE survive.
  assert.equal(t.columns[1]?.default, "'x'");
  assert.equal(t.columns[3]?.notNull, true);
});

test('reconstructs a collation from parsed name parts when no location is written', () => {
  const string = (sval: string) => ({ String: { sval } });
  assert.equal(
    extractCollationText('', { collname: [string('pg_catalog'), string('C')], location: -1 }, []),
    'pg_catalog."C"',
  );
  assert.equal(extractCollationText('', { collname: [string('c_lower')] }, []), 'c_lower');
  assert.equal(extractCollationText('', { collname: [] }, []), undefined);
});

test('reads inline storage and compression qualifiers as model words', async () => {
  const dump = [
    `CREATE TABLE public.t (`,
    `    a text STORAGE EXTERNAL COMPRESSION LZ4,`,
    `    b text STORAGE "plain",`,
    `    c text COMPRESSION pglz,`,
    `    d text STORAGE default,`,
    `    e text STORAGE sideways,`,
    `    f text COMPRESSION zstd,`,
    `    g text COMPRESSION default`,
    `);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const t = model.tables[0];
  assert.ok(t !== undefined, 'the table imports');
  // PostgreSQL matches storage words and compression methods case-insensitively.
  assert.equal(t.columns[0]?.storage, 'external');
  assert.equal(t.columns[0]?.compression, 'lz4');
  assert.equal(t.columns[1]?.storage, 'plain');
  assert.equal(t.columns[2]?.compression, 'pglz');
  // An explicit default is the model's absent value, not a flag; an unreadable word drops the
  // attribute and flags it.
  assert.equal('storage' in (t.columns[3] ?? {}), false);
  assert.equal('storage' in (t.columns[4] ?? {}), false);
  assert.equal('compression' in (t.columns[5] ?? {}), false);
  assert.equal('compression' in (t.columns[6] ?? {}), false);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped storage on public.t.e from public.t',
      'dropped compression on public.t.f from public.t',
    ],
  );
});

test('applies post-data SET STORAGE and SET COMPRESSION to the column draft', async () => {
  const dump = [
    `CREATE TABLE public.t (a text, b text, c text, d text);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN a SET STORAGE EXTERNAL;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN b SET STORAGE MAIN;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION pglz;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN d SET COMPRESSION lz4;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN d SET COMPRESSION default;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN b SET STORAGE DEFAULT;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN missing SET STORAGE EXTERNAL;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN a SET COMPRESSION sideways;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const t = model.tables[0];
  assert.ok(t !== undefined, 'the table imports');
  assert.equal(t.columns[0]?.storage, 'external');
  assert.equal(t.columns[0]?.compression, undefined);
  assert.equal(t.columns[1]?.storage, undefined);
  assert.equal(t.columns[2]?.compression, 'pglz');
  assert.equal(t.columns[3]?.compression, undefined);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'skipped SET STORAGE for unknown column public.t.missing',
      'dropped compression on public.t.a from public.t',
    ],
  );
});

test('reads table persistence, flips it, and resets it on a repeated CREATE TABLE', async () => {
  const dump = [
    `CREATE UNLOGGED TABLE public.u (id integer);`,
    `CREATE TABLE public.l (id integer);`,
    `ALTER TABLE public.l SET UNLOGGED;`,
    `ALTER TABLE public.l SET LOGGED;`,
    `ALTER TABLE public.u SET LOGGED;`,
    `CREATE UNLOGGED TABLE public.m (id integer);`,
    `CREATE TABLE public.m (id integer);`,
    `CREATE TEMPORARY TABLE public.tmp (id integer);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const byName = new Map(model.tables.map((table) => [table.name, table]));
  // SET LOGGED clears the persisted fact; a repeated CREATE TABLE replaces the table
  // wholesale; temporary persists as a flag only (it is not modeled).
  assert.equal(byName.get('u')?.persistence, undefined);
  assert.equal(byName.get('l')?.persistence, undefined);
  assert.equal(byName.get('m')?.persistence, undefined);
  assert.equal(byName.get('tmp')?.persistence, undefined);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    ['dropped temporary-table persistence from public.tmp'],
  );
});

test('keeps column attributes through the generated not-null-name strip and DROP IDENTITY', async () => {
  const dump = [
    `CREATE TABLE public.t (`,
    `    a text CONSTRAINT t_a_not_null NOT NULL COLLATE "C",`,
    `    b bigint GENERATED ALWAYS AS IDENTITY`,
    `);`,
    `ALTER TABLE ONLY public.t ALTER COLUMN a SET STORAGE EXTERNAL;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN b SET COMPRESSION lz4;`,
    `ALTER TABLE ONLY public.t ALTER COLUMN b DROP IDENTITY;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  const t = model.tables[0];
  assert.ok(t !== undefined, 'the table imports');
  const [a, b] = t.columns;
  assert.ok(a !== undefined && b !== undefined, 'both columns import');
  // The generated not-null name strips without taking the collation or storage with it.
  assert.equal('notNullName' in a, false);
  assert.equal(a.collation, '"C"');
  assert.equal(a.storage, 'external');
  // DROP IDENTITY drops the descriptor without taking the compression with it.
  assert.equal('identity' in b, false);
  assert.equal(b.notNull, true);
  assert.equal(b.compression, 'lz4');
});

test('reads the pg_dump attribute spellings captured live (PostgreSQL 16.15)', async () => {
  // Byte-for-byte shapes from the probe dump: CREATE UNLOGGED TABLE, a qualified pg_catalog
  // collation, a quoted user collation, DEFAULT before COLLATE in pg_dump's order, and the
  // post-data ALTER TABLE ONLY … SET STORAGE / SET COMPRESSION forms.
  const dump = [
    `CREATE UNLOGGED TABLE probe77.attrs (`,
    `    id integer NOT NULL,`,
    `    c_qualified text DEFAULT 'q'::text COLLATE pg_catalog."C",`,
    `    c_user text DEFAULT 'u'::text COLLATE probe77."User_C",`,
    `    s_ext text,`,
    `    s_main text,`,
    `    comp_pglz text`,
    `);`,
    `ALTER TABLE ONLY probe77.attrs ALTER COLUMN s_ext SET STORAGE EXTERNAL;`,
    `ALTER TABLE ONLY probe77.attrs ALTER COLUMN s_main SET STORAGE MAIN;`,
    `ALTER TABLE ONLY probe77.attrs ALTER COLUMN comp_pglz SET COMPRESSION pglz;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.tables, [
    {
      schema: 'probe77',
      name: 'attrs',
      columns: [
        { name: 'id', type: 'integer', notNull: true },
        {
          name: 'c_qualified',
          type: 'text',
          notNull: false,
          default: "'q'::text",
          collation: 'pg_catalog."C"',
        },
        {
          name: 'c_user',
          type: 'text',
          notNull: false,
          default: "'u'::text",
          collation: 'probe77."User_C"',
        },
        { name: 's_ext', type: 'text', notNull: false, storage: 'external' },
        { name: 's_main', type: 'text', notNull: false, storage: 'main' },
        { name: 'comp_pglz', type: 'text', notNull: false, compression: 'pglz' },
      ],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
      persistence: 'unlogged',
    },
  ]);
});

test('imports plain views and materialized views, sorted by identity', async () => {
  const dump = [
    `CREATE VIEW public.upper AS SELECT 1 AS one;`,
    '',
    `CREATE MATERIALIZED VIEW app.totals AS`,
    ` SELECT team_id, count(*) AS n FROM app.t GROUP BY team_id WITH NO DATA;`,
    '',
    `CREATE VIEW app.plain AS`,
    ` SELECT a, b /* keep columns */, 'AS' AS label`,
    `   FROM app.t WHERE a <> 'x' AND b IS NOT NULL;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The body is the source text after the top-level AS, whitespace-normalized: commas tighten,
  // comments drop, and a quoted 'AS' is body text, not the terminator. Views sort like tables.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'plain',
      materialized: false,
      definition: "SELECT a,b,'AS' AS label FROM app.t WHERE a <> 'x' AND b IS NOT NULL",
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
    },
    {
      schema: 'app',
      name: 'totals',
      materialized: true,
      definition: 'SELECT team_id,count(*) AS n FROM app.t GROUP BY team_id',
    },
    {
      schema: 'public',
      name: 'upper',
      materialized: false,
      definition: 'SELECT 1 AS one',
      columns: [{ name: 'one', type: '' }],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('imports view dependencies from range tables, qualifying unqualified names with the view schema', async () => {
  const dump = [
    `CREATE VIEW app.base AS SELECT 1 AS id;`,
    `CREATE VIEW app.mid AS SELECT id FROM base;`,
    `CREATE VIEW app.top AS SELECT mid.id FROM app.mid JOIN public.events e ON e.id = mid.id;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'base',
      materialized: false,
      definition: 'SELECT 1 AS id',
      columns: [{ name: 'id', type: '' }],
    },
    {
      schema: 'app',
      name: 'mid',
      materialized: false,
      definition: 'SELECT id FROM base',
      dependsOn: [{ kind: 'view', schema: 'app', name: 'base' }],
    },
    {
      schema: 'app',
      name: 'top',
      materialized: false,
      definition: 'SELECT mid.id FROM app.mid JOIN public.events e ON e.id = mid.id',
      dependsOn: [
        { kind: 'relation', schema: 'public', name: 'events' },
        { kind: 'view', schema: 'app', name: 'mid' },
      ],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('does not record a CTE alias as a view dependency, including nested CTEs', async () => {
  // `FROM base` inside `WITH base AS (…)` reads the CTE, not the modeled view of the same name.
  // CTEs cannot be schema-qualified, so a qualified `public.base` still is a real dependency.
  const dump = [
    `CREATE VIEW public.base AS SELECT 1 AS id;`,
    `CREATE VIEW public.dep AS WITH base AS (SELECT 2 AS id) SELECT id FROM base;`,
    `CREATE VIEW public.nested AS WITH outer_cte AS (WITH base AS (SELECT 3 AS id) SELECT id FROM base) SELECT id FROM outer_cte;`,
    `CREATE VIEW public.qualified AS WITH base AS (SELECT 4 AS id) SELECT q.id FROM public.base q JOIN base b ON q.id = b.id;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const dependencies = (name: string) => model.views.find((view) => view.name === name)?.dependsOn;
  assert.deepEqual(dependencies('base'), undefined);
  assert.deepEqual(dependencies('dep'), undefined);
  assert.deepEqual(dependencies('nested'), undefined);
  assert.deepEqual(dependencies('qualified'), [{ kind: 'view', schema: 'public', name: 'base' }]);
  assert.deepEqual(diagnostics, []);
});

test('a CTE alias does not make a legitimate view column rewrite refuse the plan', async () => {
  // Both sides carry the same CTE body; only `base`'s column is renamed. With verifiable types on
  // both sides the rename must plan a drop and recreate of `base` without a false refusal from the
  // alias `dep` never reads as a relation.
  const baselineDump = [
    `CREATE VIEW public.base AS SELECT 1 AS id;`,
    `CREATE VIEW public.dep AS WITH base AS (SELECT 2 AS id) SELECT id FROM base;`,
  ].join('\n');
  const targetDump = [
    `CREATE VIEW public.base AS SELECT 1 AS ident;`,
    `CREATE VIEW public.dep AS WITH base AS (SELECT 2 AS id) SELECT id FROM base;`,
  ].join('\n');

  // Dump-derived columns carry an unknown type, so inject canonical types to make both sides
  // verifiable; the dependency facts under test still come from the importer.
  const typedBase = (model: Model, column: string): Model => ({
    ...model,
    views: model.views.map((view) =>
      view.name === 'base' && view.schema === 'public'
        ? { ...view, columns: [{ name: column, type: 'integer' }] }
        : view,
    ),
  });
  const baseline = typedBase((await importDump(baselineDump)).model, 'id');
  const target = typedBase((await importDump(targetDump)).model, 'ident');

  const steps = plan(baseline, target).steps;
  const viewNames = (kind: 'drop-view' | 'create-view') =>
    steps.flatMap((step) => (step.kind === kind ? [step.view.name] : []));
  assert.deepEqual(viewNames('drop-view'), ['base']);
  assert.deepEqual(viewNames('create-view'), ['base']);
});

test('classifies a forward view dependency against the completed import, not DDL order', async () => {
  // The dependent is declared before its base. Both facts are recorded before finalization, so
  // `base` must still be a `view` fact and the resulting plan must create it before its dependent.
  const dump = [
    `CREATE VIEW public.dep AS SELECT id FROM public.base;`,
    `CREATE VIEW public.base AS SELECT 1 AS id;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'public',
      name: 'base',
      materialized: false,
      definition: 'SELECT 1 AS id',
      columns: [{ name: 'id', type: '' }],
    },
    {
      schema: 'public',
      name: 'dep',
      materialized: false,
      definition: 'SELECT id FROM public.base',
      dependsOn: [{ kind: 'view', schema: 'public', name: 'base' }],
    },
  ]);
  assert.deepEqual(diagnostics, []);

  const emptyModel: Model = { tables: [], sequences: [], views: [], extensions: [] };
  const created = plan(emptyModel, model).steps.flatMap((step) =>
    step.kind === 'create-view' ? [step.view.name] : [],
  );
  assert.deepEqual(created, ['base', 'dep']);
});

test('imports table and sequence range dependencies as relations, deduplicated by identity', async () => {
  const dump = [
    `CREATE TABLE app.t (id integer);`,
    `CREATE VIEW app.v AS SELECT a.id FROM app.t a JOIN app.t b ON a.id = b.id, app.t_id_seq;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'v',
      materialized: false,
      definition: 'SELECT a.id FROM app.t a JOIN app.t b ON a.id = b.id,app.t_id_seq',
      dependsOn: [
        { kind: 'relation', schema: 'app', name: 't' },
        { kind: 'relation', schema: 'app', name: 't_id_seq' },
      ],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('records target-list aliases as view output columns with unknown types', async () => {
  const dump = [
    `CREATE VIEW app.aliased AS SELECT 1 AS one, 2 AS "Two";`,
    `CREATE MATERIALIZED VIEW app.mv_aliased AS SELECT 3 AS three WITH NO DATA;`,
    `CREATE VIEW app.partial AS SELECT 4 AS four, 5;`,
    `CREATE VIEW app.parenthesized (p, q) AS SELECT 6, 7;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'aliased',
      materialized: false,
      definition: 'SELECT 1 AS one,2 AS "Two"',
      columns: [
        { name: 'one', type: '' },
        { name: 'Two', type: '' },
      ],
    },
    {
      schema: 'app',
      name: 'mv_aliased',
      materialized: true,
      definition: 'SELECT 3 AS three',
      columns: [{ name: 'three', type: '' }],
    },
    {
      schema: 'app',
      name: 'parenthesized',
      materialized: false,
      definition: 'SELECT 6,7',
    },
    {
      schema: 'app',
      name: 'partial',
      materialized: false,
      definition: 'SELECT 4 AS four,5',
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.parenthesized',
      message: 'dropped view column list from app.parenthesized',
    },
  ]);
});

test('reads view check options from the clause and from a check_option reloption', async () => {
  const dump = [
    `CREATE VIEW app.local AS SELECT id FROM app.t WITH LOCAL CHECK OPTION;`,
    `CREATE VIEW app.implicit AS SELECT id FROM app.t WITH CHECK OPTION;`,
    `CREATE VIEW app.option WITH (check_option='cascaded') AS SELECT id FROM app.t;`,
    `CREATE VIEW app.both WITH (check_option='cascaded') AS SELECT id FROM app.t WITH LOCAL CHECK OPTION;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The clause wins over the reloption; a bare WITH CHECK OPTION is cascaded, as the engine
  // reads it. The overridden option is flagged, never silently dropped.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'both',
      materialized: false,
      definition: 'SELECT id FROM app.t',
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
      checkOption: 'local',
    },
    {
      schema: 'app',
      name: 'implicit',
      materialized: false,
      definition: 'SELECT id FROM app.t',
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
      checkOption: 'cascaded',
    },
    {
      schema: 'app',
      name: 'local',
      materialized: false,
      definition: 'SELECT id FROM app.t',
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
      checkOption: 'local',
    },
    {
      schema: 'app',
      name: 'option',
      materialized: false,
      definition: 'SELECT id FROM app.t',
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
      checkOption: 'cascaded',
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.both',
      message: 'dropped view option check_option=cascaded from app.both',
    },
  ]);
});

test('flags every view reloption by name, still importing the view', async () => {
  const dump = [
    `CREATE VIEW app.options WITH (security_barrier, security_invoker=true, fillfactor=70, toast.autovacuum_enabled=false) AS SELECT id FROM app.t;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'options',
      materialized: false,
      definition: 'SELECT id FROM app.t',
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.options',
      message: 'dropped view option security_barrier from app.options',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.options',
      message: 'dropped view option security_invoker=true from app.options',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.options',
      message: 'dropped view option fillfactor=70 from app.options',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.options',
      message: 'dropped view option toast.autovacuum_enabled=false from app.options',
    },
  ]);
});

test('flags view and materialized-view column lists, keeping the views', async () => {
  const dump = [
    `CREATE VIEW app.columns (a, b) AS SELECT 1, 2;`,
    `CREATE MATERIALIZED VIEW app.mv_columns (a) AS SELECT 1 WITH NO DATA;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'columns',
      materialized: false,
      definition: 'SELECT 1,2',
    },
    {
      schema: 'app',
      name: 'mv_columns',
      materialized: true,
      definition: 'SELECT 1',
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.columns',
      message: 'dropped view column list from app.columns',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_columns',
      message: 'dropped materialized view column list from app.mv_columns',
    },
  ]);
});

test('flags the materialized-view access method, tablespace, IF NOT EXISTS, and data clause', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW IF NOT EXISTS app.mv_flags (a) USING heap WITH (fillfactor=70, check_option='local') TABLESPACE pg_default AS SELECT 1 WITH DATA;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The options are named but the view imports; a check option cannot travel on a materialized
  // view, so it stays a dropped option rather than a modeled field.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv_flags',
      materialized: true,
      definition: 'SELECT 1',
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_flags',
      message: 'dropped IF NOT EXISTS from app.mv_flags',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_flags',
      message: 'dropped materialized view column list from app.mv_flags',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_flags',
      message: 'dropped materialized view access method heap from app.mv_flags',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_flags',
      message: 'dropped view option fillfactor=70 from app.mv_flags',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_flags',
      message: 'dropped view option check_option=local from app.mv_flags',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_flags',
      message: 'dropped materialized view tablespace pg_default from app.mv_flags',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_flags',
      message: 'dropped WITH DATA from app.mv_flags',
    },
  ]);
});

test('distinguishes WITH NO DATA, WITH DATA, and the implicit populated state', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv_no_data AS SELECT 1 WITH NO DATA;`,
    `CREATE MATERIALIZED VIEW app.mv_data AS SELECT 'WITH DATA' AS note WITH DATA;`,
    `CREATE MATERIALIZED VIEW app.mv_none AS SELECT 1;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The model has no populated state and render always writes WITH NO DATA: an explicit
  // WITH DATA and a clause-less (server-default populated) statement are both losses, with
  // distinct names. The body's quoted 'WITH DATA' is untouched.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv_data',
      materialized: true,
      definition: "SELECT 'WITH DATA' AS note",
      columns: [{ name: 'note', type: '' }],
    },
    { schema: 'app', name: 'mv_no_data', materialized: true, definition: 'SELECT 1' },
    { schema: 'app', name: 'mv_none', materialized: true, definition: 'SELECT 1' },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_data',
      message: 'dropped WITH DATA from app.mv_data',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.mv_none',
      message: 'dropped implicit populated state from app.mv_none',
    },
  ]);
});

test('flags non-default view and materialized-view persistence defensively', async () => {
  const dump = [
    `CREATE TEMP VIEW app.temp_view AS SELECT 1;`,
    `CREATE UNLOGGED VIEW app.unlogged_view AS SELECT 1;`,
    `CREATE UNLOGGED MATERIALIZED VIEW app.unlogged_mv AS SELECT 1;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // PostgreSQL rejects unlogged views and materialized views and pg_dump never emits temp
  // objects, so these forms only arrive hand-authored; they import as plain objects and the
  // dropped persistence is named rather than normalized away silently.
  assert.deepEqual(model.views, [
    { schema: 'app', name: 'temp_view', materialized: false, definition: 'SELECT 1' },
    { schema: 'app', name: 'unlogged_mv', materialized: true, definition: 'SELECT 1' },
    { schema: 'app', name: 'unlogged_view', materialized: false, definition: 'SELECT 1' },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.temp_view',
      message: 'dropped temporary-view persistence from app.temp_view',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.unlogged_view',
      message: 'dropped unlogged-view persistence from app.unlogged_view',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.unlogged_mv',
      message: 'dropped unlogged-materialized-view persistence from app.unlogged_mv',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.unlogged_mv',
      message: 'dropped implicit populated state from app.unlogged_mv',
    },
  ]);
});

test('skips recursive views once, matching the keyword case and ignoring comments and quotes', async () => {
  const dump = [
    `CREATE RECURSIVE VIEW app.recursive_view (n) AS SELECT 1;`,
    `CREATE TEMP RECURSIVE VIEW app.temp_recursive_view (n) AS SELECT 1;`,
    `CREATE /* not recursive */ VIEW app.not_recursive AS SELECT 1;`,
    `CREATE VIEW app."Recursive" AS SELECT 1;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The parser rewrites the form into a view-named recursive CTE with synthetic locations and
  // the raw body after AS omits the CTE, so it is skipped whole — once, even with TEMP, whose
  // persistence flag would otherwise also fire. A comment or quoted identifier never matches.
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.recursive_view',
      message:
        'skipped CREATE RECURSIVE VIEW app.recursive_view (recursive views are not represented yet)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.temp_recursive_view',
      message:
        'skipped CREATE RECURSIVE VIEW app.temp_recursive_view (recursive views are not represented yet)',
    },
  ]);
  assert.deepEqual(model.views, [
    { schema: 'app', name: 'Recursive', materialized: false, definition: 'SELECT 1' },
    { schema: 'app', name: 'not_recursive', materialized: false, definition: 'SELECT 1' },
  ]);
});

test('keeps the last definition of a repeated view, including the loop-repair CREATE OR REPLACE', async () => {
  const dump = [
    `CREATE VIEW app.loop AS SELECT 1 AS a;`,
    `CREATE OR REPLACE VIEW app.loop AS SELECT 1 AS a, 2 AS b;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // pg_dump emits a dummy CREATE VIEW and a post-data CREATE OR REPLACE VIEW to break a
  // dependency loop; the import holds one view and the last definition wins.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'loop',
      materialized: false,
      definition: 'SELECT 1 AS a,2 AS b',
      columns: [
        { name: 'a', type: '' },
        { name: 'b', type: '' },
      ],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('lets a repeated identity change kind, last definition winning', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.kind AS SELECT 1;`,
    `CREATE VIEW app.kind AS SELECT 2;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // A duplicate with a different materialized flag is an invalid dump; overwrite keeps the
  // model single-valued. The first statement's populated-state loss is still reported.
  assert.deepEqual(model.views, [
    { schema: 'app', name: 'kind', materialized: false, definition: 'SELECT 2' },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.kind',
      message: 'dropped implicit populated state from app.kind',
    },
  ]);
});

test('extracts view bodies past comments, quotes, dollar quotes, CTEs, and non-ASCII text', async () => {
  const dump = [
    `CREATE VIEW app.cte AS WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT n FROM t;`,
    `CREATE VIEW app.quoted AS SELECT (a + 1) AS "AS" FROM app.t;`,
    `CREATE VIEW app.dollar AS SELECT a, (b + 1) AS c, $$WITH NO DATA$$ AS d, $tag$ ? AS ? $tag$ AS e FROM app.t;`,
    `/* café */ CREATE VIEW app.utf8 AS SELECT 'é' AS e;`,
    `CREATE MATERIALIZED VIEW app.mv_literal AS SELECT 'WITH NO DATA' AS note WITH NO DATA;`,
    `CREATE MATERIALIZED VIEW app.mv_ord AS SELECT * FROM generate_series(1, 2) WITH ORDINALITY WITH NO DATA;`,
    `CREATE VIEW app.ord_view AS SELECT * FROM generate_series(1, 2) WITH ORDINALITY;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'cte',
      materialized: false,
      definition:
        'WITH RECURSIVE t(n) AS(SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT n FROM t',
      // `FROM t` here is the recursive CTE's own alias, not a relation the view reads.
    },
    {
      schema: 'app',
      name: 'dollar',
      materialized: false,
      definition: 'SELECT a,(b + 1) AS c,$$WITH NO DATA$$ AS d,$tag$ ? AS ? $tag$ AS e FROM app.t',
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
    },
    {
      schema: 'app',
      name: 'mv_literal',
      materialized: true,
      definition: "SELECT 'WITH NO DATA' AS note",
      columns: [{ name: 'note', type: '' }],
    },
    {
      schema: 'app',
      name: 'mv_ord',
      materialized: true,
      definition: 'SELECT * FROM generate_series(1,2) WITH ORDINALITY',
    },
    {
      schema: 'app',
      name: 'ord_view',
      materialized: false,
      definition: 'SELECT * FROM generate_series(1,2) WITH ORDINALITY',
    },
    {
      schema: 'app',
      name: 'quoted',
      materialized: false,
      definition: 'SELECT(a + 1) AS "AS" FROM app.t',
      columns: [{ name: 'AS', type: '' }],
      dependsOn: [{ kind: 'relation', schema: 'app', name: 't' }],
    },
    {
      schema: 'app',
      name: 'utf8',
      materialized: false,
      definition: "SELECT 'é' AS e",
      columns: [{ name: 'e', type: '' }],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('imports a materialized view index, canonicalized to unnamed', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE UNIQUE INDEX mv_a_idx ON app.mv USING btree (a);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The matview owns the index now. `mv_a_idx` is the server form for an unnamed unique index,
  // so canonicalization strips it exactly as it does on a table, with no diagnostic.
  assert.deepEqual(model.tables, []);
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 1 AS a',
      columns: [{ name: 'a', type: '' }],
      indexes: [{ unique: true, columns: ['a'] }],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('imports plain, unique, unnamed, and concurrent materialized view indexes', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a, 2 AS b WITH NO DATA;`,
    `CREATE INDEX plain_b ON app.mv USING btree (b);`,
    `CREATE UNIQUE INDEX uniq_a ON app.mv USING btree (a);`,
    `CREATE INDEX mv_a_b_idx ON app.mv USING btree (a, b);`,
    `CREATE INDEX CONCURRENTLY conc_ab ON app.mv USING btree (a, b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The generated `mv_a_b_idx` strips to unnamed and sorts first; a named index keeps its name,
  // and `concurrently` is stored only for the statement that states it.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 1 AS a,2 AS b',
      columns: [
        { name: 'a', type: '' },
        { name: 'b', type: '' },
      ],
      indexes: [
        { unique: false, columns: ['a', 'b'] },
        { name: 'conc_ab', unique: false, columns: ['a', 'b'], concurrently: true },
        { name: 'plain_b', unique: false, columns: ['b'] },
        { name: 'uniq_a', unique: true, columns: ['a'] },
      ],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('skips an index on a plain view with the exact plain-view diagnostic', async () => {
  const dump = [
    `CREATE VIEW app.v AS SELECT 1 AS a;`,
    `CREATE INDEX v_a_idx ON app.v USING btree (a);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'v',
      materialized: false,
      definition: 'SELECT 1 AS a',
      columns: [{ name: 'a', type: '' }],
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.v_a_idx',
      message: 'skipped CREATE INDEX app.v_a_idx (indexes are not supported on a plain view)',
    },
  ]);
});

test('keeps the table-not-imported skip for an index whose owner is unknown', async () => {
  const dump = [`CREATE INDEX ghost_a_idx ON app.ghost USING btree (a);`].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables, []);
  assert.deepEqual(model.views, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.ghost_a_idx',
      message: 'skipped CREATE INDEX app.ghost_a_idx (table not imported)',
    },
  ]);
});

test('clears materialized view indexes on a repeated CREATE MATERIALIZED VIEW', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 2 AS b WITH NO DATA;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The second definition replaces the whole draft, dropping the earlier index with it.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 2 AS b',
      columns: [{ name: 'b', type: '' }],
    },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('keeps table indexes byte-identical alongside a materialized view index', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `CREATE MATERIALIZED VIEW public.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX t_b_idx ON public.t USING btree (b);`,
    `CREATE UNIQUE INDEX ON public.t (b);`,
    `CREATE INDEX CONCURRENTLY t_ab_idx ON public.t USING btree (a, b);`,
    `CREATE INDEX mv_a_idx ON public.mv USING btree (a);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.tables[0]!.indexes, [
    { unique: false, columns: ['b'] },
    { unique: true, columns: ['b'] },
    { name: 't_ab_idx', unique: false, columns: ['a', 'b'], concurrently: true },
  ]);
  assert.deepEqual(model.views[0]!.indexes, [{ unique: false, columns: ['a'] }]);
  assert.deepEqual(diagnostics, []);
});

test('skips a materialized view index outside the minimal envelope', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a, 2 AS b WITH NO DATA;`,
    `CREATE INDEX mv_ab_idx ON app.mv USING btree (a) INCLUDE (b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 1 AS a,2 AS b',
      columns: [
        { name: 'a', type: '' },
        { name: 'b', type: '' },
      ],
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.mv_ab_idx',
      message: 'skipped CREATE INDEX app.mv_ab_idx (INCLUDE)',
    },
  ]);
});

test('resolves a comment on a materialized-view index onto Index.comment', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_a_idx IS 'note';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The comment resolves by the stored name at comment time, then canonicalization strips the
  // synthesized name and keeps the comment.
  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 1 AS a',
      columns: [{ name: 'a', type: '' }],
      indexes: [{ unique: false, columns: ['a'], comment: 'note' }],
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), []);
});

test('resolves a comment on an unnamed materialized-view index by its synthesized name', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_a_idx IS 'note';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 1 AS a',
      columns: [{ name: 'a', type: '' }],
      indexes: [{ unique: false, columns: ['a'], comment: 'note' }],
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), []);
});

test('keeps a custom named materialized-view index name and its comment', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX mv_named_idx ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_named_idx IS 'named';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 1 AS a',
      columns: [{ name: 'a', type: '' }],
      indexes: [{ name: 'mv_named_idx', unique: false, columns: ['a'], comment: 'named' }],
    },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), []);
});

test('takes the last comment on a materialized-view index and clears it on NULL or empty', async () => {
  const lastWinsDump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_a_idx IS 'first';`,
    `COMMENT ON INDEX app.mv_a_idx IS 'second';`,
  ].join('\n');

  const lastWins = await importDump(lastWinsDump);
  assert.deepEqual(lastWins.diagnostics.map(describeDiagnostic), []);
  assert.deepEqual(lastWins.model.views[0]?.indexes, [
    { unique: false, columns: ['a'], comment: 'second' },
  ]);

  const clearDump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_a_idx IS 'x';`,
    `COMMENT ON INDEX app.mv_a_idx IS NULL;`,
  ].join('\n');

  const cleared = await importDump(clearDump);
  assert.deepEqual(cleared.diagnostics.map(describeDiagnostic), []);
  const clearedIndex = cleared.model.views[0]?.indexes?.[0];
  assert.ok(clearedIndex !== undefined, 'the materialized-view index is imported');
  assert.equal('comment' in clearedIndex, false);

  const emptyClearDump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_a_idx IS 'x';`,
    `COMMENT ON INDEX app.mv_a_idx IS '';`,
  ].join('\n');

  const emptyCleared = await importDump(emptyClearDump);
  assert.deepEqual(emptyCleared.diagnostics.map(describeDiagnostic), []);
  const emptyClearedIndex = emptyCleared.model.views[0]?.indexes?.[0];
  assert.ok(emptyClearedIndex !== undefined, 'the materialized-view index is imported');
  assert.equal('comment' in emptyClearedIndex, false);
});

test('drops a materialized-view index comment with a repeated CREATE MATERIALIZED VIEW', async () => {
  const replacedDump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_a_idx IS 'gone';`,
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 2 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
  ].join('\n');

  const replaced = await importDump(replacedDump);
  assert.deepEqual(replaced.diagnostics.map(describeDiagnostic), []);
  assert.deepEqual(replaced.model.views, [
    {
      schema: 'app',
      name: 'mv',
      materialized: true,
      definition: 'SELECT 2 AS a',
      columns: [{ name: 'a', type: '' }],
      indexes: [{ unique: false, columns: ['a'] }],
    },
  ]);

  const keptDump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 2 AS a WITH NO DATA;`,
    `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
    `COMMENT ON INDEX app.mv_a_idx IS 'kept';`,
  ].join('\n');

  const kept = await importDump(keptDump);
  assert.deepEqual(kept.diagnostics.map(describeDiagnostic), []);
  assert.deepEqual(kept.model.views[0]?.indexes, [
    { unique: false, columns: ['a'], comment: 'kept' },
  ]);
});

test('flags unresolved and cross-schema index comments and resolves a shared name to the table index', async () => {
  const missing = await importDump(`COMMENT ON INDEX app.missing IS 'x';`);
  assert.deepEqual(missing.diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.missing',
      message: 'dropped comment from app.missing',
    },
  ]);

  const crossSchema = await importDump(
    [
      `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
      `CREATE INDEX mv_a_idx ON app.mv USING btree (a);`,
      `COMMENT ON INDEX public.mv_a_idx IS 'x';`,
    ].join('\n'),
  );
  assert.deepEqual(crossSchema.diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.mv_a_idx',
      message: 'dropped comment from public.mv_a_idx',
    },
  ]);
  assert.deepEqual(crossSchema.model.views[0]?.indexes, [{ unique: false, columns: ['a'] }]);

  const sharedName = await importDump(
    [
      `CREATE TABLE app.t (a integer);`,
      `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a WITH NO DATA;`,
      `CREATE INDEX shared_idx ON app.t USING btree (a);`,
      `CREATE INDEX shared_idx ON app.mv USING btree (a);`,
      `COMMENT ON INDEX app.shared_idx IS 'table';`,
    ].join('\n'),
  );
  assert.deepEqual(sharedName.diagnostics.map(describeDiagnostic), []);
  const table = sharedName.model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(table.indexes, [
    { name: 'shared_idx', unique: false, columns: ['a'], comment: 'table' },
  ]);
  assert.deepEqual(sharedName.model.views[0]?.indexes, [
    { name: 'shared_idx', unique: false, columns: ['a'] },
  ]);
});

test('flags WITHOUT OVERLAPS on a primary key and imports the plain key', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer, during tsrange);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id, during WITHOUT OVERLAPS);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The temporal attribute is dropped and the plain key imports; `t_pkey` is PostgreSQL's
  // conventional primary-key name, so it canonicalizes back to unnamed as it does without the
  // attribute.
  assert.deepEqual(table.primaryKey, { columns: ['id', 'during'] });
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped WITHOUT OVERLAPS on primary key t_pkey from public.t',
    },
  ]);
});

test('flags WITHOUT OVERLAPS on a unique constraint and imports the plain key', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer, during tsrange);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT u_period UNIQUE (id, during WITHOUT OVERLAPS);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.uniqueConstraints, [{ name: 'u_period', columns: ['id', 'during'] }]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    ['dropped WITHOUT OVERLAPS on unique constraint u_period from public.t'],
  );
});

test('flags PERIOD once per foreign key, whichever side carries it', async () => {
  const dump = [
    `CREATE TABLE public.p (id integer, during tsrange);`,
    `CREATE TABLE public.t (a integer, b integer);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT f_period_ref FOREIGN KEY (a, PERIOD b) REFERENCES public.p (id);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT f_period_target FOREIGN KEY (a) REFERENCES public.p (id, PERIOD during);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT f_period_both FOREIGN KEY (a, PERIOD b) REFERENCES public.p (id, PERIOD during);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  const foreignKey = (name: string) =>
    table.foreignKeys.find((candidate) => candidate.name === name);
  assert.deepEqual(foreignKey('f_period_ref')?.columns, ['a', 'b']);
  assert.deepEqual(foreignKey('f_period_ref')?.referencedColumns, ['id']);
  assert.deepEqual(foreignKey('f_period_target')?.columns, ['a']);
  assert.deepEqual(foreignKey('f_period_target')?.referencedColumns, ['id', 'during']);
  assert.deepEqual(foreignKey('f_period_both')?.columns, ['a', 'b']);
  assert.deepEqual(foreignKey('f_period_both')?.referencedColumns, ['id', 'during']);

  // A period on either side, or on both, is one dropped attribute, never two.
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped PERIOD on foreign key f_period_ref from public.t',
      'dropped PERIOD on foreign key f_period_target from public.t',
      'dropped PERIOD on foreign key f_period_both from public.t',
    ],
  );
});

test('flags NO INHERIT on a not-null constraint in every shape', async () => {
  const dump = [
    `CREATE TABLE public.nn (a integer NOT NULL NO INHERIT);`,
    `CREATE TABLE public.named (a integer, CONSTRAINT nn_a NOT NULL a NO INHERIT);`,
    `CREATE TABLE public.altered (a integer);`,
    `ALTER TABLE ONLY public.altered ADD CONSTRAINT nn_a NOT NULL a NO INHERIT;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const columnsOf = (name: string) => {
    const table = model.tables.find((candidate) => candidate.name === name);
    assert.ok(table, `table ${name} is imported`);
    return table.columns;
  };

  // The not-null fact survives every shape; the inheritance attribute is the dropped part.
  assert.deepEqual(columnsOf('nn'), [{ name: 'a', type: 'integer', notNull: true }]);
  assert.deepEqual(columnsOf('named'), [
    { name: 'a', type: 'integer', notNull: true, notNullName: 'nn_a' },
  ]);
  assert.deepEqual(columnsOf('altered'), [
    { name: 'a', type: 'integer', notNull: true, notNullName: 'nn_a' },
  ]);

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped NO INHERIT on not-null constraint from public.nn',
      'dropped NO INHERIT on not-null constraint nn_a from public.named',
      'dropped NO INHERIT on not-null constraint nn_a from public.altered',
    ],
  );
});

test('reads unnamed temporal and inheritance forms with the bare constraint kind', async () => {
  const dump = [
    `CREATE TABLE public.p (id integer, during tsrange);`,
    `CREATE TABLE public.t (a integer, b integer, PRIMARY KEY (a, b WITHOUT OVERLAPS), UNIQUE (a, b WITHOUT OVERLAPS), FOREIGN KEY (a, PERIOD b) REFERENCES public.p (id));`,
    `CREATE TABLE public.nn (a integer NOT NULL NO INHERIT);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // Unnamed PK and unique constraints read the bare kind; the unnamed foreign key keeps the
  // builder's `on <identity>` label.
  assert.deepEqual(table.primaryKey, { columns: ['a', 'b'] });
  assert.deepEqual(table.uniqueConstraints, [{ columns: ['a', 'b'] }]);
  assert.deepEqual(
    table.foreignKeys.map((foreignKey) => ({
      name: foreignKey.name,
      columns: foreignKey.columns,
    })),
    [{ name: undefined, columns: ['a', 'b'] }],
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped WITHOUT OVERLAPS on primary key from public.t',
      'dropped WITHOUT OVERLAPS on unique constraint from public.t',
      'dropped PERIOD on foreign key on public.t from public.t',
      'dropped NO INHERIT on not-null constraint from public.nn',
    ],
  );
});

test('orders the temporal and inheritance flags with the constraint they drop from', async () => {
  const dump = [
    `CREATE TABLE public.p (id integer, during tsrange);`,
    `CREATE TABLE public.t (id integer, during tsrange, a integer, b integer, CONSTRAINT t_a_nn NOT NULL a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id, during WITHOUT OVERLAPS);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey_dup PRIMARY KEY (id, during WITHOUT OVERLAPS);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT u_period UNIQUE NULLS NOT DISTINCT (id, during WITHOUT OVERLAPS) INCLUDE (a);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT f_period FOREIGN KEY (a, PERIOD b) REFERENCES public.p (id, PERIOD during);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_other NOT NULL a NO INHERIT;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The duplicate primary key keeps the first declaration; its attribute flag precedes the
  // `additional primary key` flag the attach path adds.
  assert.deepEqual(table.primaryKey, { columns: ['id', 'during'] });

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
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
      message: 'dropped WITHOUT OVERLAPS on primary key t_pkey_dup from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped additional primary key from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NULLS NOT DISTINCT on unique constraint u_period from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped INCLUDE on unique constraint u_period from public.t',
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
      message: 'dropped PERIOD on foreign key f_period from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped additional not-null constraint on public.t.a from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NO INHERIT on not-null constraint t_other from public.t',
    },
  ]);
});

test('flags NO INHERIT beside a not-null merge conflict', async () => {
  // Two real names for one not-null fact: the merge keeps the first and reports the conflict,
  // and the inheritance attribute is dropped either way, after the conflict flag.
  const dump = [
    `CREATE TABLE public.t (a integer CONSTRAINT t_a_nn NOT NULL, CONSTRAINT t_other NOT NULL a NO INHERIT);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: true, notNullName: 't_a_nn' },
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped additional not-null constraint on public.t.a from public.t',
      'dropped NO INHERIT on not-null constraint t_other from public.t',
    ],
  );
});

test('flags NO INHERIT beside an inline not-null merge conflict', async () => {
  // Two real inline names for one not-null fact: the merge keeps the first and reports the
  // conflict, and the inline inheritance attribute is dropped either way, after the conflict
  // flag — the inline twin of the table-level case above.
  const dump = [
    `CREATE TABLE public.t (a integer CONSTRAINT t_a_nn NOT NULL CONSTRAINT t_other NOT NULL NO INHERIT);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: true, notNullName: 't_a_nn' },
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped additional not-null constraint on public.t.a from public.t',
      'dropped NO INHERIT on not-null constraint t_other from public.t',
    ],
  );
});

test('drops temporal and inheritance forms whole, leaving the same model', async () => {
  const withForms = [
    `CREATE TABLE public.p (id integer, during tsrange);`,
    `CREATE TABLE public.t (id integer, during tsrange, a integer, CONSTRAINT t_pkey PRIMARY KEY (id, during WITHOUT OVERLAPS), CONSTRAINT u_period UNIQUE (id, during WITHOUT OVERLAPS), CONSTRAINT f_period FOREIGN KEY (a, PERIOD during) REFERENCES public.p (id, PERIOD during), CONSTRAINT nn_a NOT NULL a NO INHERIT);`,
  ].join('\n');
  const withoutForms = [
    `CREATE TABLE public.p (id integer, during tsrange);`,
    `CREATE TABLE public.t (id integer, during tsrange, a integer, CONSTRAINT t_pkey PRIMARY KEY (id, during), CONSTRAINT u_period UNIQUE (id, during), CONSTRAINT f_period FOREIGN KEY (a, during) REFERENCES public.p (id, during), CONSTRAINT nn_a NOT NULL a);`,
  ].join('\n');

  const { model: withModel, diagnostics } = await importDump(withForms);
  const { model: withoutModel } = await importDump(withoutForms);

  assert.deepEqual(diff(withModel, withoutModel), []);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped WITHOUT OVERLAPS on primary key t_pkey from public.t',
      'dropped WITHOUT OVERLAPS on unique constraint u_period from public.t',
      'dropped PERIOD on foreign key f_period from public.t',
      'dropped NO INHERIT on not-null constraint nn_a from public.t',
    ],
  );
});

test('imports CREATE EXTENSION with its install schema, ignoring IF NOT EXISTS', async () => {
  const dump = [
    `CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;`,
    `CREATE EXTENSION hstore WITH SCHEMA hs1;`,
    `CREATE EXTENSION citext WITH SCHEMA first SCHEMA second;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  // Extensions sort by name, not by source order: pgcrypto is written first and imports last.
  assert.deepEqual(model.extensions, [
    { name: 'citext', schema: 'second' },
    { name: 'hstore', schema: 'hs1' },
    { name: 'pgcrypto', schema: 'public' },
  ]);
});

test('flags CREATE EXTENSION version and cascade options, keeping the extension', async () => {
  const dump = `CREATE EXTENSION hstore WITH SCHEMA hs1 VERSION '1.4' CASCADE;`;

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.extensions, [{ name: 'hstore', schema: 'hs1' }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'hstore',
      message: 'dropped VERSION from extension hstore',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'hstore',
      message: 'dropped CASCADE from extension hstore',
    },
  ]);
});

test('replaces a repeated CREATE EXTENSION wholesale and clears its comment', async () => {
  const dump = [
    `CREATE EXTENSION hstore WITH SCHEMA hs1;`,
    `COMMENT ON EXTENSION hstore IS 'gone';`,
    `CREATE EXTENSION hstore WITH SCHEMA public;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.extensions, [{ name: 'hstore', schema: 'public' }]);
});

test('skips a CREATE EXTENSION without WITH SCHEMA and keeps an earlier draft', async () => {
  const dump = [
    `CREATE EXTENSION hstore WITH SCHEMA hs1;`,
    `COMMENT ON EXTENSION hstore IS 'kept';`,
    `CREATE EXTENSION hstore;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The schema-less definition is named and never replaces the imported draft or its comment.
  assert.deepEqual(model.extensions, [{ name: 'hstore', schema: 'hs1', comment: 'kept' }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'hstore',
      message: 'skipped CREATE EXTENSION hstore (no WITH SCHEMA)',
    },
  ]);
});

test('imports and clears an extension comment', async () => {
  const dump = [
    `CREATE EXTENSION hstore WITH SCHEMA hs1;`,
    `CREATE EXTENSION citext WITH SCHEMA public;`,
    `CREATE EXTENSION pgcrypto WITH SCHEMA public;`,
    `COMMENT ON EXTENSION hstore IS 'key/value store';`,
    `COMMENT ON EXTENSION citext IS 'case';`,
    `COMMENT ON EXTENSION citext IS NULL;`,
    `COMMENT ON EXTENSION pgcrypto IS 'crypto';`,
    `COMMENT ON EXTENSION pgcrypto IS '';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.extensions, [
    { name: 'citext', schema: 'public' },
    { name: 'hstore', schema: 'hs1', comment: 'key/value store' },
    { name: 'pgcrypto', schema: 'public' },
  ]);
});

test('flags a comment on an extension the import has not seen', async () => {
  const dump = [
    `COMMENT ON EXTENSION hstore IS 'x';`,
    `CREATE EXTENSION hstore WITH SCHEMA hs1;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  // The unresolved comment is named, never turned into a phantom extension.
  assert.deepEqual(model.extensions, [{ name: 'hstore', schema: 'hs1' }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'hstore',
      message: 'dropped comment from hstore',
    },
  ]);
});

test('skips extension updates, member statements, and drops by name', async () => {
  const dump = [
    `CREATE EXTENSION hstore WITH SCHEMA hs1;`,
    `ALTER EXTENSION hstore UPDATE;`,
    `ALTER EXTENSION hstore UPDATE TO '1.4';`,
    `ALTER EXTENSION hstore SET SCHEMA hs2;`,
    `ALTER EXTENSION hstore ADD TABLE public.t;`,
    `ALTER EXTENSION hstore DROP FUNCTION public.f(integer);`,
    `DROP EXTENSION hstore;`,
    `DROP EXTENSION IF EXISTS citext;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(model.extensions, [{ name: 'hstore', schema: 'hs1' }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'hstore',
      message: 'skipped ALTER EXTENSION hstore UPDATE',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'hstore',
      message: 'skipped ALTER EXTENSION hstore UPDATE',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'hstore',
      message: 'skipped ALTER EXTENSION hstore SET SCHEMA hs2',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'hstore',
      message: 'skipped ALTER EXTENSION hstore ADD TABLE',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'hstore',
      message: 'skipped ALTER EXTENSION hstore DROP FUNCTION',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'hstore',
      message: 'skipped DROP EXTENSION hstore',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'citext',
      message: 'skipped DROP EXTENSION citext',
    },
  ]);
});

test('flags an unknown CREATE EXTENSION option the grammar cannot write', () => {
  // The extension grammar admits only SCHEMA, VERSION, and CASCADE, so the catch-all flag is
  // pinned on a fabricated option list rather than through DDL.
  const position = { offset: 0, line: 1, column: 1 };
  const statement: ParsedStatement = { sql: '', start: position, end: position, result: {} };
  const diagnostics: Parameters<typeof readCreateExtensionOptions>[3] = [];

  const schema = readCreateExtensionOptions(
    statement,
    'hstore',
    [{ DefElem: { defname: 'something_else' } }],
    diagnostics,
  );

  assert.equal(schema, undefined);
  assert.deepEqual(
    diagnostics.map((entry) => entry.diagnostic),
    [
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'hstore',
        message: 'dropped something_else from extension hstore',
        position,
      },
    ],
  );
});

test('describes an extension rename, which the grammar cannot write', () => {
  // PostgreSQL has no ALTER EXTENSION … RENAME; the branch is defensive, and its wording is
  // pinned directly so a fabricated or future tree cannot fall back to the generic description.
  assert.deepEqual(
    describeStatement({
      RenameStmt: {
        renameType: 'OBJECT_EXTENSION',
        object: { String: { sval: 'hstore' } },
        newname: 'hstore2',
      },
    }),
    { description: 'ALTER EXTENSION hstore RENAME', object: 'hstore' },
  );
});

test('imports comments on every modeled family, including synthesized names', async () => {
  // The constraints and the index are declared unnamed (or with their conventional names), so
  // each comment resolves against the server form the importer would synthesize, and stays on
  // the node after canonicalization strips the name.
  const dump = [
    `CREATE SEQUENCE public.s;`,
    `CREATE TABLE public.t (`,
    `    id bigint PRIMARY KEY,`,
    `    a integer UNIQUE,`,
    `    b integer,`,
    `    CONSTRAINT t_b_check CHECK (b > 0)`,
    `);`,
    `ALTER TABLE ONLY public.t ADD CONSTRAINT t_b_fkey FOREIGN KEY (b) REFERENCES public.other(id);`,
    `CREATE TABLE public.other (id bigint PRIMARY KEY);`,
    `CREATE INDEX t_b_idx ON public.t USING btree (b);`,
    `CREATE VIEW public.v AS SELECT 1;`,
    `CREATE MATERIALIZED VIEW public.mv AS SELECT 1 WITH NO DATA;`,
    `COMMENT ON TABLE public.t IS 'table';`,
    `COMMENT ON COLUMN public.t.a IS 'column';`,
    `COMMENT ON SEQUENCE public.s IS 'sequence';`,
    `COMMENT ON VIEW public.v IS 'view';`,
    `COMMENT ON MATERIALIZED VIEW public.mv IS 'matview';`,
    `COMMENT ON INDEX t_b_idx IS 'index';`,
    `COMMENT ON CONSTRAINT t_pkey ON public.t IS 'primary';`,
    `COMMENT ON CONSTRAINT t_a_key ON public.t IS 'unique';`,
    `COMMENT ON CONSTRAINT t_b_check ON public.t IS 'check';`,
    `COMMENT ON CONSTRAINT t_b_fkey ON public.t IS 'foreign';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(diagnostics, []);

  assert.equal(table.comment, 'table');
  assert.equal(table.columns.find((column) => column.name === 'a')?.comment, 'column');
  assert.deepEqual(table.primaryKey, { columns: ['id'], comment: 'primary' });
  assert.deepEqual(table.uniqueConstraints, [{ columns: ['a'], comment: 'unique' }]);
  assert.deepEqual(table.checkConstraints, [{ expression: 'b > 0', comment: 'check' }]);
  assert.deepEqual(table.foreignKeys, [
    {
      columns: ['b'],
      referencedTable: { schema: 'public', name: 'other' },
      referencedColumns: ['id'],
      comment: 'foreign',
    },
  ]);
  assert.deepEqual(table.indexes, [{ unique: false, columns: ['b'], comment: 'index' }]);

  assert.equal(model.sequences[0]?.comment, 'sequence');
  assert.deepEqual(
    model.views.map((view) => `${view.name}:${String(view.comment)}`),
    ['mv:matview', 'v:view'],
  );
});

test('defaults unqualified comment targets to public and flags an under-qualified column', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE SEQUENCE public.s;`,
    `CREATE VIEW public.v AS SELECT 1;`,
    `COMMENT ON TABLE t IS 'table';`,
    `COMMENT ON SEQUENCE s IS 'sequence';`,
    `COMMENT ON VIEW v IS 'view';`,
    `COMMENT ON COLUMN t.a IS 'column';`,
    `COMMENT ON COLUMN a IS 'lost';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.equal(model.tables[0]?.comment, 'table');
  assert.equal(model.tables[0]?.columns[0]?.comment, 'column');
  assert.equal(model.sequences[0]?.comment, 'sequence');
  assert.equal(model.views[0]?.comment, 'view');
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'a',
      message: 'dropped comment from a',
    },
  ]);
});

test("clears a comment on IS NULL and on IS ''", async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer);`,
    `COMMENT ON TABLE public.t IS 'gone';`,
    `COMMENT ON COLUMN public.t.a IS 'gone';`,
    `COMMENT ON TABLE public.t IS NULL;`,
    `COMMENT ON COLUMN public.t.a IS '';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables[0];
  assert.ok(table, 'the table is imported');
  assert.deepEqual(diagnostics, []);
  assert.equal('comment' in table, false);
  assert.equal('comment' in table.columns[0]!, false);
});

test('flags every comment target the import cannot resolve, keeping skips for unmodeled families', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE SEQUENCE public.s;`,
    `CREATE VIEW public.v AS SELECT 1;`,
    `CREATE MATERIALIZED VIEW public.mv AS SELECT 1 WITH NO DATA;`,
    `CREATE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON TABLE public.missing IS 'x';`,
    `COMMENT ON COLUMN public.t.missing IS 'x';`,
    `COMMENT ON COLUMN public.v.c IS 'x';`,
    `COMMENT ON SEQUENCE public.missing IS 'x';`,
    `COMMENT ON VIEW public.missing IS 'x';`,
    `COMMENT ON VIEW public.mv IS 'x';`,
    `COMMENT ON MATERIALIZED VIEW public.v IS 'x';`,
    `COMMENT ON INDEX public.missing IS 'x';`,
    `COMMENT ON CONSTRAINT missing ON public.t IS 'x';`,
    `COMMENT ON SCHEMA public IS '';`,
    `COMMENT ON FOREIGN TABLE public.ft IS 'x';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.missing',
      message: 'dropped comment from public.missing',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t.missing',
      message: 'dropped comment from public.t.missing',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.v.c',
      message: 'dropped comment from public.v.c',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.missing',
      message: 'dropped comment from public.missing',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.missing',
      message: 'dropped comment from public.missing',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.mv',
      message: 'dropped comment from public.mv',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.v',
      message: 'dropped comment from public.v',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.missing',
      message: 'dropped comment from public.missing',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t.missing',
      message: 'dropped comment from public.t.missing',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public',
      message: 'skipped COMMENT ON SCHEMA public',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.ft',
      message: 'skipped COMMENT ON FOREIGN TABLE public.ft',
    },
  ]);

  // A flagged comment is never stored anywhere.
  const table = model.tables[0];
  assert.ok(table, 'the table is imported');
  assert.equal('comment' in table, false);
  assert.deepEqual(table.columns, [{ name: 'a', type: 'integer', notNull: false }]);
});

test('retains not-null constraint comments while keeping generated names stripped', async () => {
  const dump = [
    `CREATE TABLE public.t (`,
    `    a integer CONSTRAINT a_nn NOT NULL,`,
    `    b integer NOT NULL,`,
    `    c integer NOT NULL,`,
    `    CONSTRAINT t_b_not_null CHECK (b > 0)`,
    `);`,
    `COMMENT ON CONSTRAINT a_nn ON public.t IS 'explicit';`,
    `COMMENT ON CONSTRAINT t_c_not_null ON public.t IS 'generated';`,
    `COMMENT ON CONSTRAINT t_b_not_null ON public.t IS 'check';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics, [], 'comments on named not-null constraints are no longer flagged');
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // An explicit name keeps both name and comment; a generated name strips to unnamed but keeps
  // its comment. The check slot still wins over column b's generated not-null name, so b has
  // neither a check comment nor a not-null comment.
  assert.deepEqual(table.columns, [
    {
      name: 'a',
      type: 'integer',
      notNull: true,
      notNullName: 'a_nn',
      notNullComment: 'explicit',
    },
    { name: 'b', type: 'integer', notNull: true },
    { name: 'c', type: 'integer', notNull: true, notNullComment: 'generated' },
  ]);
  assert.deepEqual(table.checkConstraints, [
    { name: 't_b_not_null', expression: 'b > 0', comment: 'check' },
  ]);
});

test('stores no not-null comment when the constraint carries none', async () => {
  const dump = `CREATE TABLE public.t (a integer CONSTRAINT a_nn NOT NULL, b integer NOT NULL);`;
  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics, []);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(table.columns, [
    { name: 'a', type: 'integer', notNull: true, notNullName: 'a_nn' },
    { name: 'b', type: 'integer', notNull: true },
  ]);
  for (const column of table.columns) {
    assert.equal('notNullComment' in column, false, 'an absent comment adds no field');
  }
});

test('keeps the NO INHERIT flag beside a retained not-null comment', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, CONSTRAINT a_nn NOT NULL a NO INHERIT);`,
    `COMMENT ON CONSTRAINT a_nn ON public.t IS 'x';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(table.columns, [
    {
      name: 'a',
      type: 'integer',
      notNull: true,
      notNullName: 'a_nn',
      notNullComment: 'x',
    },
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    ['dropped NO INHERIT on not-null constraint a_nn from public.t'],
    'the NO INHERIT wording and order are unchanged',
  );
});

test('keeps the last repeated comment on every modeled family', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer UNIQUE);`,
    `CREATE SEQUENCE public.s;`,
    `CREATE VIEW public.v AS SELECT 1;`,
    `CREATE INDEX t_a_idx ON public.t USING btree (a);`,
    `COMMENT ON TABLE public.t IS 'first';`,
    `COMMENT ON TABLE public.t IS 'second';`,
    `COMMENT ON COLUMN public.t.a IS 'first';`,
    `COMMENT ON COLUMN public.t.a IS 'second';`,
    `COMMENT ON SEQUENCE public.s IS 'first';`,
    `COMMENT ON SEQUENCE public.s IS 'second';`,
    `COMMENT ON VIEW public.v IS 'first';`,
    `COMMENT ON VIEW public.v IS 'second';`,
    `COMMENT ON CONSTRAINT t_a_key ON public.t IS 'first';`,
    `COMMENT ON CONSTRAINT t_a_key ON public.t IS 'second';`,
    `COMMENT ON INDEX t_a_idx IS 'first';`,
    `COMMENT ON INDEX t_a_idx IS 'second';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(diagnostics, []);
  assert.equal(table.comment, 'second');
  assert.equal(table.columns[0]?.comment, 'second');
  assert.deepEqual(table.uniqueConstraints, [{ columns: ['a'], comment: 'second' }]);
  assert.deepEqual(table.indexes, [{ unique: false, columns: ['a'], comment: 'second' }]);
  assert.equal(model.sequences[0]?.comment, 'second');
  assert.equal(model.views[0]?.comment, 'second');
});

test('clears table, sequence, view, and materialized-view comments when a create is repeated', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `COMMENT ON TABLE public.t IS 'gone';`,
    `CREATE TABLE public.t (b integer);`,
    `CREATE SEQUENCE public.s;`,
    `COMMENT ON SEQUENCE public.s IS 'gone';`,
    `CREATE SEQUENCE public.s START WITH 5;`,
    `CREATE VIEW public.v AS SELECT 1 AS a;`,
    `COMMENT ON VIEW public.v IS 'gone';`,
    `COMMENT ON COLUMN public.v.a IS 'gone column';`,
    `CREATE VIEW public.v AS SELECT 2 AS a;`,
    `CREATE MATERIALIZED VIEW public.mv AS SELECT 1 AS a WITH NO DATA;`,
    `COMMENT ON MATERIALIZED VIEW public.mv IS 'gone';`,
    `COMMENT ON COLUMN public.mv.a IS 'gone column';`,
    `CREATE MATERIALIZED VIEW public.mv AS SELECT 2 AS a WITH NO DATA;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ['b'],
  );
  assert.equal('comment' in table, false);
  assert.equal(model.sequences[0]?.start, '5');
  assert.equal('comment' in (model.sequences[0] ?? {}), false);
  const view = model.views.find((candidate) => candidate.name === 'v');
  assert.ok(view, 'the view is imported');
  assert.equal(view.definition, 'SELECT 2 AS a');
  assert.equal('comment' in view, false);
  assert.deepEqual(view.columns, [{ name: 'a', type: '' }]);
  const materialized = model.views.find((candidate) => candidate.name === 'mv');
  assert.ok(materialized, 'the materialized view is imported');
  assert.equal(materialized.definition, 'SELECT 2 AS a');
  assert.equal('comment' in materialized, false);
  assert.deepEqual(materialized.columns, [{ name: 'a', type: '' }]);
});

test('CREATE OR REPLACE VIEW retains view and retained-column comments', async () => {
  const dump = [
    `CREATE VIEW public.v AS SELECT 1 AS a, 2 AS b;`,
    `COMMENT ON VIEW public.v IS 'kept view';`,
    `COMMENT ON COLUMN public.v.a IS 'kept column';`,
    `CREATE OR REPLACE VIEW public.v AS SELECT 3 AS a, 4 AS b, 5 AS c;`,
    `CREATE VIEW public.unmodeled AS SELECT 1 AS old_a, 2 AS old_b;`,
    `COMMENT ON VIEW public.unmodeled IS 'kept unmodeled view';`,
    `COMMENT ON COLUMN public.unmodeled.old_a IS 'kept unmodeled column';`,
    `CREATE OR REPLACE VIEW public.unmodeled AS SELECT 1, 2;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics, []);

  const view = model.views.find((candidate) => candidate.name === 'v');
  assert.ok(view, 'the view is imported');
  assert.equal(view.definition, 'SELECT 3 AS a,4 AS b,5 AS c');
  assert.equal(view.comment, 'kept view');
  assert.deepEqual(view.columns, [
    { name: 'a', type: '', comment: 'kept column' },
    { name: 'b', type: '' },
    { name: 'c', type: '' },
  ]);

  const unmodeled = model.views.find((candidate) => candidate.name === 'unmodeled');
  assert.ok(unmodeled, 'the unmodeled view is imported');
  assert.equal(unmodeled.definition, 'SELECT 1,2');
  assert.equal(unmodeled.comment, 'kept unmodeled view');
  assert.deepEqual(unmodeled.columns, [
    { name: 'old_a', type: '', comment: 'kept unmodeled column' },
    { name: 'old_b', type: '' },
  ]);
});

test('imports, replaces, and clears identity-sequence comments on inline and ALTER-added identities', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME t_id_seq));`,
    `COMMENT ON SEQUENCE public.t_id_seq IS 'first';`,
    `COMMENT ON SEQUENCE public.t_id_seq IS 'second';`,
    `CREATE TABLE public.u (id integer NOT NULL);`,
    `ALTER TABLE public.u ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME u_id_seq);`,
    `COMMENT ON SEQUENCE public.u_id_seq IS 'added';`,
    `CREATE TABLE public.c (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME c_id_seq));`,
    `COMMENT ON SEQUENCE public.c_id_seq IS 'gone';`,
    `COMMENT ON SEQUENCE public.c_id_seq IS NULL;`,
    `CREATE TABLE public.e (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME e_id_seq));`,
    `COMMENT ON SEQUENCE public.e_id_seq IS 'gone';`,
    `COMMENT ON SEQUENCE public.e_id_seq IS '';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics, []);
  const identityOf = (name: string) =>
    model.tables.find((candidate) => candidate.name === name)?.columns[0]?.identity;
  assert.equal(identityOf('t')?.comment, 'second');
  assert.equal(identityOf('u')?.comment, 'added');
  assert.equal(identityOf('c')?.comment, undefined);
  assert.equal('comment' in (identityOf('c') ?? {}), false);
  assert.equal('comment' in (identityOf('e') ?? {}), false);
});

test('retains an identity-sequence comment across later ALTER TABLE SET identity clauses', async () => {
  const dump = [
    `CREATE TABLE public.t (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME t_id_seq));`,
    `COMMENT ON SEQUENCE public.t_id_seq IS 'kept';`,
    `ALTER TABLE public.t ALTER COLUMN id SET GENERATED BY DEFAULT SET INCREMENT BY 2 SET START WITH 10 SET CACHE 5 SET CYCLE;`,
    `CREATE TABLE public.r (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME r_old_seq));`,
    `COMMENT ON SEQUENCE public.r_old_seq IS 'renamed';`,
    `ALTER TABLE public.r ALTER COLUMN id SET SEQUENCE NAME r_new_seq;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics, []);
  const t = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(t, 'the table is imported');
  assert.deepEqual(t.columns[0]?.identity, {
    generated: 'by default',
    sequenceName: { schema: 'public', name: 't_id_seq' },
    increment: '2',
    minValue: '1',
    maxValue: '2147483647',
    start: '10',
    cache: '5',
    cycle: true,
    comment: 'kept',
  });
  const r = model.tables.find((candidate) => candidate.name === 'r');
  assert.ok(r, 'the renamed-sequence table is imported');
  assert.deepEqual(r.columns[0]?.identity?.sequenceName, {
    schema: 'public',
    name: 'r_new_seq',
  });
  assert.equal(r.columns[0]?.identity?.comment, 'renamed');
});

test('flags forward, unknown, and ambiguous identity-sequence comments', async () => {
  const dump = [
    `COMMENT ON SEQUENCE public.t_id_seq IS 'forward';`,
    `CREATE TABLE public.t (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME t_id_seq));`,
    `COMMENT ON SEQUENCE public.missing_seq IS 'unknown';`,
    `CREATE TABLE public.a (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME shared_seq));`,
    `CREATE TABLE public.b (id integer GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME shared_seq));`,
    `COMMENT ON SEQUENCE public.shared_seq IS 'ambiguous';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_id_seq',
      message: 'dropped comment from public.t_id_seq',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.missing_seq',
      message: 'dropped comment from public.missing_seq',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.shared_seq',
      message: 'dropped comment from public.shared_seq',
    },
  ]);
  for (const name of ['t', 'a', 'b']) {
    const table = model.tables.find((candidate) => candidate.name === name);
    assert.ok(table, `table ${name} is imported`);
    assert.equal('comment' in (table.columns[0]?.identity ?? {}), false);
  }
});

test('imports, replaces, and clears view output-column comments while table columns stay unchanged', async () => {
  const dump = [
    `CREATE TABLE public.t (x integer);`,
    `CREATE VIEW public.v AS SELECT 1 AS a, 2 AS b;`,
    `CREATE MATERIALIZED VIEW public.mv AS SELECT 3 AS c WITH NO DATA;`,
    `COMMENT ON COLUMN public.t.x IS 'table column';`,
    `COMMENT ON COLUMN public.v.a IS 'first';`,
    `COMMENT ON COLUMN public.v.a IS 'second';`,
    `COMMENT ON COLUMN public.v.b IS 'gone';`,
    `COMMENT ON COLUMN public.v.b IS NULL;`,
    `COMMENT ON COLUMN public.mv.c IS 'matview column';`,
    `CREATE VIEW public.w AS SELECT 4 AS d;`,
    `COMMENT ON COLUMN public.w.d IS 'gone';`,
    `COMMENT ON COLUMN public.w.d IS '';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics, []);
  assert.equal(model.tables[0]?.columns[0]?.comment, 'table column');
  const view = model.views.find((candidate) => candidate.name === 'v');
  assert.ok(view, 'the plain view is imported');
  assert.deepEqual(view.columns, [
    { name: 'a', type: '', comment: 'second' },
    { name: 'b', type: '' },
  ]);
  const materialized = model.views.find((candidate) => candidate.name === 'mv');
  assert.ok(materialized, 'the materialized view is imported');
  assert.deepEqual(materialized.columns, [{ name: 'c', type: '', comment: 'matview column' }]);
  const cleared = model.views.find((candidate) => candidate.name === 'w');
  assert.ok(cleared, 'the cleared view is imported');
  assert.deepEqual(cleared.columns, [{ name: 'd', type: '' }]);
  assert.equal('comment' in (cleared.columns?.[0] ?? {}), false);
});

test('flags view output-column comments the view draft does not model', async () => {
  const dump = [
    `CREATE VIEW public.unmodeled AS SELECT 1, 2;`,
    `COMMENT ON COLUMN public.unmodeled.c IS 'x';`,
    `CREATE VIEW public.partial AS SELECT 1 AS a, 2;`,
    `COMMENT ON COLUMN public.partial.a IS 'x';`,
    `CREATE MATERIALIZED VIEW public.mv_unmodeled AS SELECT 1 WITH NO DATA;`,
    `COMMENT ON COLUMN public.mv_unmodeled.c IS 'x';`,
    `CREATE VIEW public.modeled AS SELECT 1 AS a;`,
    `COMMENT ON COLUMN public.modeled.missing IS 'x';`,
    `COMMENT ON COLUMN public.modeled.a IS 'ok';`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.unmodeled.c',
      message: 'dropped comment from public.unmodeled.c',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.partial.a',
      message: 'dropped comment from public.partial.a',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.mv_unmodeled.c',
      message: 'dropped comment from public.mv_unmodeled.c',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.modeled.missing',
      message: 'dropped comment from public.modeled.missing',
    },
  ]);
  const modeled = model.views.find((candidate) => candidate.name === 'modeled');
  assert.ok(modeled, 'the modeled view is imported');
  assert.deepEqual(modeled.columns, [{ name: 'a', type: '', comment: 'ok' }]);
  for (const name of ['unmodeled', 'partial', 'mv_unmodeled']) {
    const view = model.views.find((candidate) => candidate.name === name);
    assert.ok(view, `view ${name} is imported`);
    assert.equal('columns' in view, false);
  }
});

test('refuses a comment carrying NUL before it can reach the model', () => {
  // libpg-query rejects a NUL byte in a string literal at parse time, so the guard cannot be
  // reached through DDL; the store seam is the door a future non-DDL producer would pass through.
  const position = { offset: 0, line: 1, column: 1 };
  const statement: ParsedStatement = { sql: '', start: position, end: position, result: {} };
  const diagnostics: Parameters<typeof storeComment>[4] = [];
  const stored: (string | undefined)[] = [];

  storeComment(statement, 'public.t', 'a\u0000b', (text) => stored.push(text), diagnostics);
  assert.equal(stored.length, 0);
  assert.deepEqual(
    diagnostics.map((entry) => entry.diagnostic),
    [
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.t',
        message: 'dropped comment from public.t',
        position,
      },
    ],
  );

  // An ordinary text stores, and an absent one reaches the store as a clear.
  storeComment(statement, 'public.t', 'plain', (text) => stored.push(text), diagnostics);
  storeComment(statement, 'public.t', undefined, (text) => stored.push(text), diagnostics);
  assert.deepEqual(stored, ['plain', undefined]);
  assert.equal(diagnostics.length, 1);
});

test('imports expression, partial, and covering indexes with authored clause text', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer, b integer, c integer);`,
    `CREATE INDEX t_expr_idx ON public.t (lower(b));`,
    `CREATE INDEX t_partial_idx ON public.t (a) WHERE a > 0;`,
    `CREATE INDEX t_include_idx ON public.t (a) INCLUDE (b);`,
    `CREATE INDEX t_all_idx ON public.t (a, (a + 1)) INCLUDE (b, c) WHERE a > 0;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  assert.deepEqual(table.indexes, [
    {
      name: 't_all_idx',
      unique: false,
      columns: ['a', { expression: '(a + 1)' }],
      include: ['b', 'c'],
      where: 'a > 0',
    },
    { name: 't_expr_idx', unique: false, columns: [{ expression: 'lower(b)' }] },
    { name: 't_include_idx', unique: false, columns: ['a'], include: ['b'] },
    { name: 't_partial_idx', unique: false, columns: ['a'], where: 'a > 0' },
  ]);
  assert.deepEqual(diagnostics, []);
});

test('a materialized-view index still skips expression, partial, and INCLUDE forms whole', async () => {
  const dump = [
    `CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS a, 2 AS b WITH NO DATA;`,
    `CREATE INDEX mv_expr_idx ON app.mv ((a + 1));`,
    `CREATE INDEX mv_partial_idx ON app.mv (a) WHERE a > 0;`,
    `CREATE INDEX mv_include_idx ON app.mv (a) INCLUDE (b);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const view = model.views.find((candidate) => candidate.name === 'mv');
  assert.ok(view, 'the materialized view is imported');

  assert.deepEqual(view.indexes ?? [], []);
  assert.deepEqual(
    diagnostics.map(describeDiagnostic),
    ['app.mv_expr_idx', 'app.mv_partial_idx', 'app.mv_include_idx'].map((object) => ({
      kind: 'skip',
      code: 'unsupported-statement',
      object,
      message: `skipped CREATE INDEX ${object} (${
        object.includes('expr')
          ? 'expression element'
          : object.includes('partial')
            ? 'partial WHERE'
            : 'INCLUDE'
      })`,
    })),
  );
  const messages = diagnostics.map((diagnostic) => diagnostic.message).join('\n');
  assert.match(messages, /CREATE INDEX app\.mv_expr_idx \(expression element\)/);
  assert.match(messages, /CREATE INDEX app\.mv_include_idx \(INCLUDE\)/);
  assert.match(messages, /CREATE INDEX app\.mv_partial_idx \(partial WHERE\)/);
});

test('a constraint backed by an expression, partial, or INCLUDE index is skipped whole', async () => {
  for (const clause of [
    `CREATE UNIQUE INDEX t_backing_idx ON public.t ((a + 1));`,
    `CREATE UNIQUE INDEX t_backing_idx ON public.t (a) INCLUDE (b);`,
    `CREATE UNIQUE INDEX t_backing_idx ON public.t (a) WHERE a > 0;`,
  ]) {
    const dump = [
      `CREATE TABLE public.t (a integer, b integer);`,
      clause,
      `ALTER TABLE ONLY public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_backing_idx;`,
    ].join('\n');

    const { model, diagnostics } = await importDump(dump);
    const table = model.tables.find((candidate) => candidate.name === 't');
    assert.ok(table, 'the table is imported');

    assert.equal(table.primaryKey, undefined);
    assert.equal(table.indexes.length, 1, 'the source index is not consumed');
    assert.deepEqual(diagnostics.map(describeDiagnostic), [
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.t',
        message:
          'skipped USING INDEX t_backing_idx (expression, partial, or INCLUDE index cannot back a constraint)',
      },
    ]);
  }
});

test('an IF NOT EXISTS expression index is imported and its clause is flagged', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE INDEX IF NOT EXISTS t_expr_idx ON public.t ((a + 1));`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the table is imported');

  // The authored expression keeps its own parentheses; the name equals the generated mirror
  // for an `expr` element, so canonicalization strips it back to unnamed.
  assert.deepEqual(table.indexes, [{ unique: false, columns: [{ expression: '(a + 1)' }] }]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_expr_idx',
      message: 'dropped IF NOT EXISTS from public.t_expr_idx',
    },
  ]);
});

/** The four dump forms from the #92 fact report, with a modeled table and sequence. */
const PRIVILEGE_DUMP = [
  `CREATE TABLE app.t (id integer, email text);`,
  `CREATE SEQUENCE app.s AS integer START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;`,
  `ALTER TABLE app.t OWNER TO postgres;`,
  `ALTER SEQUENCE app.s OWNER TO postgres;`,
  `GRANT SELECT ON TABLE app.t TO app_user;`,
  `GRANT UPDATE(email) ON TABLE app.t TO app_user;`,
  `GRANT USAGE ON SEQUENCE app.s TO PUBLIC;`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT SELECT ON TABLES TO app_user;`,
].join('\n');

test('imports the four live dump forms as owner, grants, and default privileges', async () => {
  const { model, diagnostics } = await importDump(PRIVILEGE_DUMP);

  assert.deepEqual(diagnostics, []);
  const table = model.tables.find((entry) => entry.schema === 'app' && entry.name === 't');
  assert.ok(table !== undefined, 'app.t is imported');
  assert.equal(table.owner, 'postgres');
  assert.deepEqual(table.privileges, [
    { grantee: 'app_user', privileges: ['select'] },
    { grantee: 'app_user', privileges: ['update'], columns: ['email'] },
  ]);

  const sequence = model.sequences.find((entry) => entry.schema === 'app' && entry.name === 's');
  assert.ok(sequence !== undefined, 'app.s is imported');
  assert.equal(sequence.owner, 'postgres');
  assert.deepEqual(sequence.privileges, [{ grantee: 'PUBLIC', privileges: ['usage'] }]);

  assert.deepEqual(model.defaultPrivileges, [
    {
      roles: ['postgres'],
      schemas: ['app'],
      objectType: 'table',
      kind: 'grant',
      grants: [{ grantee: 'app_user', privileges: ['select'] }],
    },
  ]);
});

test('imports a PG13-style ALTER TABLE sequence owner statement', async () => {
  // pg_dump 13 emits `ALTER TABLE … OWNER TO` for sequences; pg_dump 18 emits `ALTER SEQUENCE`.
  const { model, diagnostics } = await importDump(
    [
      `CREATE SEQUENCE app.s AS integer START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;`,
      `ALTER TABLE app.s OWNER TO "Priv App User";`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  const sequence = model.sequences.find((entry) => entry.schema === 'app' && entry.name === 's');
  assert.ok(sequence !== undefined, 'app.s is imported');
  assert.equal(sequence.owner, 'Priv App User');
});

test('REVOKE ALL and an absent privilege list import as the ALL marker', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `GRANT ALL ON TABLE app.t TO app_user;`,
      `REVOKE ALL ON TABLE app.t FROM app_user;`,
      `GRANT SELECT ON TABLE app.t TO app_user;`,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.tables[0]!.privileges, [{ grantee: 'app_user', privileges: ['select'] }]);
});

test('a plain REVOKE removes a WITH GRANT OPTION grant entirely', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `GRANT SELECT ON TABLE app.t TO app_user WITH GRANT OPTION;`,
      `REVOKE SELECT ON TABLE app.t FROM app_user;`,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.tables[0]!.privileges, undefined);
});

test('REVOKE GRANT OPTION FOR clears the option but keeps the base grant', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `GRANT SELECT ON TABLE app.t TO app_user WITH GRANT OPTION;`,
      `REVOKE GRANT OPTION FOR SELECT ON TABLE app.t FROM app_user;`,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.tables[0]!.privileges, [{ grantee: 'app_user', privileges: ['select'] }]);
});

test('a plain GRANT coalesces with an existing option-bearing grant', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `GRANT SELECT ON TABLE app.t TO app_user WITH GRANT OPTION;`,
      `GRANT SELECT ON TABLE app.t TO app_user;`,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.tables[0]!.privileges, [
    { grantee: 'app_user', privileges: ['select'], grantOption: true },
  ]);
});

test('an explicit complete-looking privilege list never collapses to ALL', async () => {
  const { model } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE app.t TO app_user;`,
    ].join('\n'),
  );
  const privileges = model.tables[0]!.privileges ?? [];
  assert.equal(privileges.length, 7);
  assert.equal(
    privileges.every((grant) => grant.privileges !== 'ALL' && grant.privileges.length === 1),
    true,
  );
});

test('a same-grantee default REVOKE merges before its GRANT in one scope', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT SELECT ON TABLES TO app_user;`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app REVOKE ALL ON TABLES FROM app_user;`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT SELECT ON TABLES TO app_user;`,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.defaultPrivileges, [
    {
      roles: ['postgres'],
      schemas: ['app'],
      objectType: 'table',
      kind: 'revoke',
      grants: [{ grantee: 'app_user', privileges: 'ALL' }],
    },
    {
      roles: ['postgres'],
      schemas: ['app'],
      objectType: 'table',
      kind: 'grant',
      grants: [
        { grantee: 'app_user', privileges: ['select'] },
        { grantee: 'app_user', privileges: ['select'] },
      ],
    },
  ]);
});

test('a non-owner grantor is skipped with a pinned diagnostic', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `GRANT SELECT ON TABLE app.t TO app_user GRANTED BY other;`,
      `ALTER TABLE app.t OWNER TO postgres;`,
      `GRANT SELECT ON TABLE app.t TO app_user GRANTED BY other;`,
    ].join('\n'),
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    ['skipped GRANT statement (non-owner grantor)', 'skipped GRANT statement (non-owner grantor)'],
  );
  assert.deepEqual(model.tables[0]!.privileges, undefined);
});

test('SET SESSION AUTHORIZATION supplies the owner for grantor checks', async () => {
  const { model, diagnostics } = await importDump(
    [
      `SET SESSION AUTHORIZATION postgres;`,
      `CREATE TABLE app.t (id integer);`,
      `GRANT SELECT ON TABLE app.t TO app_user GRANTED BY postgres;`,
      `RESET SESSION AUTHORIZATION;`,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.tables[0]!.privileges, [{ grantee: 'app_user', privileges: ['select'] }]);
});

test('models routine grants and keeps named skips for unmodeled grant families', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `CREATE FUNCTION app.f() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `GRANT EXECUTE ON FUNCTION app.f() TO app_user;`,
      `REVOKE EXECUTE ON FUNCTION app.f() FROM PUBLIC;`,
      `GRANT app_user TO reader;`,
      `ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO app_user;`,
    ].join('\n'),
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    ['skipped GrantRoleStmt statement', 'skipped AlterDefaultPrivilegesStmt statement'],
  );
  assert.deepEqual(model.routines?.[0]?.privileges, [
    { grantee: 'PUBLIC', privileges: ['execute'], action: 'revoke' },
    { grantee: 'app_user', privileges: ['execute'], action: 'grant' },
  ]);
});

/** The imported table named `t`, failing loudly when the dump did not import one. */
async function importedTable(dump: string): Promise<{
  readonly table: Model['tables'][number];
  readonly diagnostics: readonly Diagnostic[];
}> {
  const { model, diagnostics } = await importDump(dump);
  const table = model.tables.find((candidate) => candidate.name === 't');
  assert.ok(table, 'the t table is imported');
  return { table, diagnostics };
}

test('imports CREATE POLICY with canonical fields in name order', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY z_last ON public.t FOR ALL TO PUBLIC USING (id > 0) WITH CHECK (id < 10);`,
      `CREATE POLICY a_first ON public.t AS RESTRICTIVE FOR SELECT TO app, reader USING (id = 1);`,
      `CREATE POLICY m_middle ON public.t FOR INSERT TO app WITH CHECK (id > 2);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.policies, [
    {
      name: 'a_first',
      command: 'select',
      permissive: false,
      roles: ['app', 'reader'],
      using: 'id = 1',
    },
    {
      name: 'm_middle',
      command: 'insert',
      permissive: true,
      roles: ['app'],
      withCheck: 'id > 2',
    },
    {
      name: 'z_last',
      command: 'all',
      permissive: true,
      roles: [],
      using: 'id > 0',
      withCheck: 'id < 10',
    },
  ]);
  // No clause is synthesized: an INSERT policy keeps only its WITH CHECK.
  assert.equal('using' in table.policies[1]!, false);
  assert.equal('rowLevelSecurity' in table, false);
});

test('imports a mixed role list containing PUBLIC as the default roles', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY public_first ON public.t TO PUBLIC, alice USING (true);`,
      `CREATE POLICY public_last ON public.t TO alice, PUBLIC USING (true);`,
    ].join('\n'),
  );

  // PUBLIC already means every role, so it collapses the whole list wherever it appears; the
  // remaining role tokens are still consumed and validated by the TO scan.
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.policies, [
    { name: 'public_first', command: 'all', permissive: true, roles: [], using: 'true' },
    { name: 'public_last', command: 'all', permissive: true, roles: [], using: 'true' },
  ]);
});

test('finds WITH CHECK across whitespace and ignores a quoted WITH CHECK literal', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY quoted ON public.t FOR UPDATE`,
      `  USING ('WITH CHECK' = id)`,
      `  WITH`,
      `  CHECK (id > 1);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.policies, [
    {
      name: 'quoted',
      command: 'update',
      permissive: true,
      roles: [],
      using: "'WITH CHECK' = id",
      withCheck: 'id > 1',
    },
  ]);
});

test('finds clauses after a table, policy, or role named using', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE public.using (id integer);`,
      `CREATE POLICY "using" ON public.using TO "using" USING (id > 0) WITH CHECK (id < 9);`,
    ].join('\n'),
  );
  const target = model.tables.find((candidate) => candidate.name === 'using');
  assert.ok(target, 'the using table is imported');
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(target.policies, [
    {
      name: 'using',
      command: 'all',
      permissive: true,
      roles: ['using'],
      using: 'id > 0',
      withCheck: 'id < 9',
    },
  ]);
});

test('skips the whole policy on an unsupported role spec', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY skipped ON public.t TO CURRENT_USER USING (id > 0);`,
    ].join('\n'),
  );

  assert.deepEqual(table.policies, []);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'skipped',
      message: 'skipped CREATE POLICY skipped ON public.t (unsupported role spec)',
    },
  ]);
});

test('skips the whole policy when its expression text cannot be cut', async () => {
  const { table, diagnostics } = await importedTable(
    [`CREATE TABLE public.t (id integer);`, `CREATE POLICY p ON public.t;`].join('\n'),
  );

  // A clause-free policy is legal and imports with its canonical defaults.
  assert.deepEqual(table.policies, [{ name: 'p', command: 'all', permissive: true, roles: [] }]);
  assert.deepEqual(diagnostics, []);

  const { statements } = await parseDump(`CREATE POLICY p ON public.t;`);
  const statement = statements[0];
  assert.ok(statement, 'the policy statement parsed');
  const node = statement.result.stmts?.[0]?.stmt;
  assert.ok(node && 'CreatePolicyStmt' in node, 'the statement is a CreatePolicyStmt');
  assert.equal(
    policyFromStatement(statement, {
      ...node.CreatePolicyStmt,
      qual: { A_Const: { boolval: { boolval: true } } },
    }),
    undefined,
    'a stated expression without a USING clause is rejected whole',
  );
});

test('skips a policy whose table was not imported', async () => {
  const { diagnostics } = await importDump(`CREATE POLICY p ON public.missing USING (true);`);

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'p',
      message: 'skipped CREATE POLICY p ON public.missing (table not imported)',
    },
  ]);
});

/** A named-role, two-clause policy used as the starting point for ALTER POLICY pins. */
const ALTER_POLICY_BASE = [
  `CREATE TABLE public.t (id integer);`,
  `CREATE POLICY p ON public.t FOR ALL TO reader USING (id > 0) WITH CHECK (id < 10);`,
];

/** The base policy after an import, with the parts an ALTER must leave alone. */
const ALTER_POLICY_EXPECTED = {
  name: 'p',
  command: 'all',
  permissive: true,
  roles: ['reader'],
  using: 'id > 0',
  withCheck: 'id < 10',
} as const;

test('imports a TO-only ALTER POLICY and keeps every omitted clause', async () => {
  const { table, diagnostics } = await importedTable(
    [...ALTER_POLICY_BASE, `ALTER POLICY p ON public.t TO writer;`].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.policies, [{ ...ALTER_POLICY_EXPECTED, roles: ['writer'] }]);
});

test('imports a USING-only ALTER POLICY and keeps roles and WITH CHECK', async () => {
  const { table, diagnostics } = await importedTable(
    [...ALTER_POLICY_BASE, `ALTER POLICY p ON public.t USING (id > 1);`].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.policies, [{ ...ALTER_POLICY_EXPECTED, using: 'id > 1' }]);
});

test('imports a WITH-CHECK-only ALTER POLICY and keeps roles and USING', async () => {
  const { table, diagnostics } = await importedTable(
    [...ALTER_POLICY_BASE, `ALTER POLICY p ON public.t WITH CHECK (id < 9);`].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.policies, [{ ...ALTER_POLICY_EXPECTED, withCheck: 'id < 9' }]);
});

test('merges chained ALTERs against the policy as imported so far, keeping name order', async () => {
  const statements = [
    `CREATE TABLE public.t (id integer);`,
    `CREATE POLICY a_first ON public.t TO reader USING (x);`,
    `CREATE POLICY p ON public.t FOR UPDATE TO reader USING (x) WITH CHECK (z);`,
    `ALTER POLICY p ON public.t TO writer;`,
    `ALTER POLICY p ON public.t USING (y);`,
    `ALTER POLICY p ON public.t TO PUBLIC;`,
  ];
  const stages = [
    { roles: ['reader'], using: 'x' },
    { roles: ['writer'], using: 'x' },
    { roles: ['writer'], using: 'y' },
    { roles: [], using: 'y' },
  ];

  for (let index = 0; index < stages.length; index += 1) {
    const count = index + 3;
    const { table, diagnostics } = await importedTable(statements.slice(0, count).join('\n'));
    assert.deepEqual(diagnostics, [], `the first ${count} statements import cleanly`);
    assert.deepEqual(
      table.policies.map((policy) => policy.name),
      ['a_first', 'p'],
      'ALTER replaces the named policy in place',
    );
    assert.deepEqual(table.policies[1], {
      name: 'p',
      command: 'update',
      permissive: true,
      ...stages[index],
      withCheck: 'z',
    });
    assert.deepEqual(table.policies[0], {
      name: 'a_first',
      command: 'all',
      permissive: true,
      roles: ['reader'],
      using: 'x',
    });
  }
});

test('skips ALTER POLICY RENAME TO with a named description and diagnostic', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY p ON public.t USING (id > 0);`,
      `ALTER POLICY p ON public.t RENAME TO q;`,
    ].join('\n'),
  );

  assert.deepEqual(table.policies, [
    { name: 'p', command: 'all', permissive: true, roles: [], using: 'id > 0' },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'p',
      message: 'skipped ALTER POLICY p ON public.t RENAME TO q (policy rename is not imported)',
    },
  ]);
  assert.deepEqual(
    describeStatement({
      RenameStmt: {
        renameType: 'OBJECT_POLICY',
        relation: { schemaname: 'public', relname: 't' },
        subname: 'p',
        newname: 'q',
      },
    }),
    { description: 'ALTER POLICY p ON public.t RENAME TO q', object: 'p' },
  );
});

test('skips an ALTER on a policy that was not imported without changing the draft', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY p ON public.t USING (id > 0);`,
      `ALTER POLICY missing ON public.t USING (false);`,
    ].join('\n'),
  );

  assert.deepEqual(table.policies, [
    { name: 'p', command: 'all', permissive: true, roles: [], using: 'id > 0' },
  ]);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'missing',
      message: 'skipped ALTER POLICY missing ON public.t (policy not imported)',
    },
  ]);
});

test('skips an ALTER on a table that was not imported', async () => {
  const { diagnostics } = await importDump(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY p ON public.t USING (id > 0);`,
      `ALTER POLICY p ON public.missing USING (false);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'p',
      message: 'skipped ALTER POLICY p ON public.missing (table not imported)',
    },
  ]);
});

test('skips the whole ALTER POLICY on every unmodeled role spec', async () => {
  for (const spec of ['CURRENT_USER', 'SESSION_USER', 'CURRENT_ROLE']) {
    const { table, diagnostics } = await importedTable(
      [...ALTER_POLICY_BASE, `ALTER POLICY p ON public.t TO ${spec};`].join('\n'),
    );

    assert.deepEqual(table.policies, [ALTER_POLICY_EXPECTED], `${spec} leaves the policy intact`);
    assert.deepEqual(diagnostics.map(describeDiagnostic), [
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'p',
        message: 'skipped ALTER POLICY p ON public.t (unsupported role spec)',
      },
    ]);
  }
});

test('refuses an ALTER POLICY whose stated expression cannot be cut', async () => {
  const { statements } = await parseDump(`ALTER POLICY p ON public.t;`);
  const statement = statements[0];
  assert.ok(statement, 'the ALTER statement parsed');
  const node = statement.result.stmts?.[0]?.stmt;
  assert.ok(node && 'AlterPolicyStmt' in node, 'the statement is an AlterPolicyStmt');
  const current: Policy = { name: 'p', command: 'all', permissive: true, roles: [] };
  const expression = { A_Const: { boolval: { boolval: true } } };

  // A stated expression with no clause in the source is refused whole; neither half becomes a
  // clause-free policy that would silently keep the wrong server-side expression.
  assert.deepEqual(
    readAlterPolicyDefinition(statement, { ...node.AlterPolicyStmt, qual: expression }, current),
    { reason: 'malformed USING clause' },
  );
  assert.deepEqual(
    readAlterPolicyDefinition(
      statement,
      { ...node.AlterPolicyStmt, with_check: expression },
      current,
    ),
    { reason: 'malformed WITH CHECK clause' },
  );
});

test('applies row-level-security statements, including FORCE while disabled', async () => {
  const forceOnly = await importedTable(
    [`CREATE TABLE public.t (id integer);`, `ALTER TABLE public.t FORCE ROW LEVEL SECURITY;`].join(
      '\n',
    ),
  );
  assert.deepEqual(forceOnly.diagnostics, []);
  assert.deepEqual(forceOnly.table.rowLevelSecurity, { enabled: false, forced: true });

  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;`,
      `ALTER TABLE public.t NO FORCE ROW LEVEL SECURITY;`,
      `ALTER TABLE public.t FORCE ROW LEVEL SECURITY;`,
      `ALTER TABLE public.t DISABLE ROW LEVEL SECURITY;`,
      `ALTER TABLE public.t NO FORCE ROW LEVEL SECURITY;`,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, []);
  assert.equal('rowLevelSecurity' in table, false, 'both-false state is absent');

  const enabled = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `ALTER TABLE ONLY public.t ENABLE ROW LEVEL SECURITY;`,
      `ALTER TABLE ONLY public.t FORCE ROW LEVEL SECURITY;`,
    ].join('\n'),
  );
  assert.deepEqual(enabled.table.rowLevelSecurity, { enabled: true, forced: true });
});

test('skips a row-level-security statement naming a missing table', async () => {
  const { diagnostics } = await importDump(`ALTER TABLE public.missing ENABLE ROW LEVEL SECURITY;`);
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.missing',
      message: 'skipped ALTER TABLE public.missing (table not imported)',
    },
  ]);
});

test('a repeated CREATE TABLE clears policies and row-level security state', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer);`,
      `CREATE POLICY p ON public.t USING (id > 0);`,
      `ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;`,
      `ALTER TABLE public.t FORCE ROW LEVEL SECURITY;`,
      `CREATE TABLE public.t (id integer, name text);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.policies, []);
  assert.equal('rowLevelSecurity' in table, false);
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ['id', 'name'],
  );
});

// ---- Workstream 1: modeled generated columns and table storage parameters, precise flags ----

test('imports a STORED generated column with an opaque, whitespace-normalized expression', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (`,
      `    id integer,`,
      `    doubled integer GENERATED ALWAYS AS (id * 2) STORED`,
      `);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.columns[1]?.generated, { expression: 'id * 2', stored: true });
});

test('slices a generated expression across nested parens, quoted strings and comments', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (`,
      `    id integer,`,
      `    label text GENERATED ALWAYS AS (concat('x)', 'y') || /* ) */ (id::text)) STORED`,
      `);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.columns[1]?.generated, {
    expression: "concat('x)','y') ||(id::text)",
    stored: true,
  });
});

test('reads PG18 virtual generated columns from generated_kind, never generated_when', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (`,
      `    id integer,`,
      `    bare integer GENERATED ALWAYS AS (id + 1),`,
      `    virt integer GENERATED ALWAYS AS (id + 2) VIRTUAL,`,
      `    kept integer GENERATED ALWAYS AS (id + 3) STORED,`,
      `    ident bigint GENERATED ALWAYS AS IDENTITY`,
      `);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(
    table.columns.map((column) => column.generated),
    [
      undefined,
      { expression: 'id + 1', stored: false },
      { expression: 'id + 2', stored: false },
      { expression: 'id + 3', stored: true },
      undefined,
    ],
  );
  // `GENERATED … AS IDENTITY` uses generated_when but is not a generated column.
  assert.ok(table.columns[4]?.identity !== undefined);
});

test('flags an impossible generated column that also carries DEFAULT', async () => {
  const { table, diagnostics } = await importedTable(
    `CREATE TABLE public.t (a integer DEFAULT 5 GENERATED ALWAYS AS (a * 2) STORED);`,
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped generated column expression with DEFAULT on public.t.a from public.t',
    },
  ]);
  // Both sides of the impossible combination are dropped, never stored together.
  assert.equal('default' in table.columns[0]!, false);
  assert.equal('generated' in table.columns[0]!, false);
});

test('flags a virtual generated column backing an index, unique or primary key', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (`,
      `    a integer GENERATED ALWAYS AS (1),`,
      `    b integer,`,
      `    PRIMARY KEY (a),`,
      `    UNIQUE (a)`,
      `);`,
      `CREATE INDEX t_a_idx ON public.t (a);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'virtual generated column a on public.t cannot back an index, unique or primary key',
    },
  ]);
  assert.deepEqual(table.columns[0]?.generated, { expression: '1', stored: false });
  assert.equal('primaryKey' in table, false);
  assert.deepEqual(table.uniqueConstraints, []);
  assert.deepEqual(table.indexes, []);
});

test('flags a generated expression that references another generated column', async () => {
  const { table, diagnostics } = await importedTable(
    `CREATE TABLE public.t (a integer GENERATED ALWAYS AS (1) STORED, b integer GENERATED ALWAYS AS (a + 1) STORED);`,
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'generated column b on public.t references another generated column',
    },
  ]);
  // The flag records the loss; both columns still import with their opaque expressions.
  assert.deepEqual(
    table.columns.map((column) => column.generated),
    [
      { expression: '1', stored: true },
      { expression: 'a + 1', stored: true },
    ],
  );
});

test('does not flag an unquoted token matching a case-sensitive quoted generated sibling', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (`,
      `    "A" integer GENERATED ALWAYS AS (1) STORED,`,
      `    a integer,`,
      `    b integer GENERATED ALWAYS AS (a + 1) STORED`,
      `);`,
    ].join('\n'),
  );

  // `b` reads the non-generated lowercase `a`; the quoted generated `"A"` is a different column.
  assert.deepEqual(diagnostics, []);
  assert.equal(table.columns[2]?.generated?.expression, 'a + 1');
});

test('flags an expression naming an exactly-cased quoted generated sibling', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (`,
      `    "A" integer GENERATED ALWAYS AS (1) STORED,`,
      `    "B" integer GENERATED ALWAYS AS ("A" + 1) STORED`,
      `);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'generated column B on public.t references another generated column',
    },
  ]);
  assert.equal(table.columns[1]?.generated?.expression, '"A" + 1');
});

test('does not flag generated expressions naming a non-generated sibling or a string', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (`,
      `    a integer,`,
      `    b integer GENERATED ALWAYS AS (a + 1) STORED,`,
      `    c integer GENERATED ALWAYS AS (length('a') + 1) STORED`,
      `);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(
    table.columns.map((column) => column.generated),
    [
      undefined,
      { expression: 'a + 1', stored: true },
      { expression: "length('a') + 1", stored: true },
    ],
  );
});

test('keeps a primary key on a STORED generated column without a flag', async () => {
  const { table, diagnostics } = await importedTable(
    `CREATE TABLE public.t (a integer GENERATED ALWAYS AS (1) STORED PRIMARY KEY);`,
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.primaryKey, { columns: ['a'] });
  assert.deepEqual(table.columns[0]?.generated, { expression: '1', stored: true });
});

test('emits precise flags for typed tables, ON COMMIT modes and temporary persistence', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE public.typed OF public.mytype;`,
      `CREATE TEMPORARY TABLE public.drop_commit (id integer) ON COMMIT DROP;`,
      `CREATE TEMPORARY TABLE public.delete_commit (id integer) ON COMMIT DELETE ROWS;`,
      `CREATE TEMPORARY TABLE public.preserve_commit (id integer) ON COMMIT PRESERVE ROWS;`,
      `CREATE TEMPORARY TABLE public.plain_temp (id integer);`,
    ].join('\n'),
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.message),
    [
      'dropped typed-table definition OF public.mytype from public.typed',
      'dropped all columns derived from the unmodeled composite type OF public.mytype from public.typed',
      'dropped temporary-table persistence from public.drop_commit',
      'dropped ON COMMIT DROP from public.drop_commit',
      'dropped temporary-table persistence from public.delete_commit',
      'dropped ON COMMIT DELETE ROWS from public.delete_commit',
      'dropped temporary-table persistence from public.preserve_commit',
      'dropped ON COMMIT PRESERVE ROWS from public.preserve_commit',
      'dropped temporary-table persistence from public.plain_temp',
    ],
  );
  assert.ok(diagnostics.every((diagnostic) => diagnostic.kind === 'flag'));
  assert.ok(diagnostics.every((diagnostic) => diagnostic.code === 'unsupported-attribute'));
  const typed = model.tables.find((table) => table.name === 'typed');
  assert.deepEqual(typed?.columns, []);
});

test('imports CREATE TABLE storage parameters with namespaces and textual values', async () => {
  const { table, diagnostics } = await importedTable(
    `CREATE TABLE public.t (id integer) WITH (fillfactor = 70, toast.autovacuum_enabled = false, autovacuum_vacuum_scale_factor = 0.1);`,
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.storageParameters, {
    autovacuum_vacuum_scale_factor: '0.1',
    fillfactor: '70',
    'toast.autovacuum_enabled': 'false',
  });
});

test('applies ALTER TABLE SET and RESET storage parameters in statement order', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer) WITH (fillfactor = 70);`,
      `ALTER TABLE public.t SET (fillfactor = 80, toast.autovacuum_enabled = true);`,
      `ALTER TABLE public.t SET (fillfactor = DEFAULT);`,
      `ALTER TABLE public.t RESET (toast.autovacuum_enabled);`,
      `ALTER TABLE public.t SET (autovacuum_analyze_scale_factor = 0.05);`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(table.storageParameters, { autovacuum_analyze_scale_factor: '0.05' });
});

test('flags a duplicate storage parameter and drops the whole option map', async () => {
  const { table, diagnostics } = await importedTable(
    `CREATE TABLE public.t (id integer) WITH (fillfactor = 70, fillfactor = 80, autovacuum_enabled = true);`,
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        'duplicate storage parameter fillfactor on public.t is not representable; dropping all storage parameters from public.t',
    },
  ]);
  assert.equal('storageParameters' in table, false);
});

test('flags a quoted DEFAULT storage-parameter value and drops every parameter', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer) WITH (fillfactor = 70);`,
      `ALTER TABLE public.t SET (toast.autovacuum_enabled = 'default');`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        "quoted 'default' storage parameter toast.autovacuum_enabled on public.t is not representable; dropping all storage parameters from public.t",
    },
  ]);
  assert.equal('storageParameters' in table, false);
});

test("flags an E'default' storage-parameter value and drops every parameter", async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer) WITH (fillfactor = 70);`,
      `ALTER TABLE public.t SET (fillfactor = E'default');`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        "quoted 'default' storage parameter fillfactor on public.t is not representable; dropping all storage parameters from public.t",
    },
  ]);
  assert.equal('storageParameters' in table, false);
});

test("flags a U&'default' storage-parameter value and drops every parameter", async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer) WITH (fillfactor = 70);`,
      `ALTER TABLE public.t SET (fillfactor = U&'default');`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        "quoted 'default' storage parameter fillfactor on public.t is not representable; dropping all storage parameters from public.t",
    },
  ]);
  assert.equal('storageParameters' in table, false);
});

test("flags a U&'…' UESCAPE-quoted default storage-parameter value and drops every parameter", async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer) WITH (fillfactor = 70);`,
      `ALTER TABLE public.t SET (fillfactor = U&'!0064efault' UESCAPE '!');`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        "quoted 'default' storage parameter fillfactor on public.t is not representable; dropping all storage parameters from public.t",
    },
  ]);
  assert.equal('storageParameters' in table, false);
  const emptyModel: Model = { tables: [], sequences: [], views: [], extensions: [] };
  const model: Model = { ...emptyModel, tables: [table] };
  const sql = renderSql(plan(emptyModel, model));
  assert.equal(sql.includes("fillfactor = 'default'"), false, `no quoted default in ${sql}`);
});

test('a raw-SQL scan distinguishes unquoted DEFAULT, quoted default and unlocatable options', async () => {
  const { statements } = await parseDump(
    `ALTER TABLE public.t SET (a = DEFAULT, b = 'default', c = 5);`,
  );
  const statement = statements[0];
  assert.ok(statement !== undefined, 'the statement parses');
  const node = statement.result.stmts?.[0]?.stmt;
  assert.ok(node !== undefined && 'AlterTableStmt' in node, 'an ALTER TABLE parses');
  const command = node.AlterTableStmt.cmds?.[0];
  assert.ok(command !== undefined && 'AlterTableCmd' in command, 'the command parses');
  const list = command.AlterTableCmd.def;
  assert.ok(list !== undefined && 'List' in list, 'the option list parses');
  const options = (list.List.items ?? []).map((item) => {
    assert.ok('DefElem' in item, 'each item is a DefElem');
    return item.DefElem;
  });

  assert.deepEqual(
    options.map((option) => relOptionSpelling(statement.sql, option)),
    ['reset', 'quoted-default', 'value'],
  );
  assert.equal(relOptionSpelling(statement.sql, { defname: 'x' }), 'unlocatable');
  assert.equal(relOptionValueText({ FuncCall: {} }), undefined);
  assert.equal(relOptionValueText({ Integer: { ival: 70 } }), '70');
});

test('does not create storage parameters from ALTER VIEW or ALTER MATERIALIZED VIEW SET', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE VIEW public.v AS SELECT 1;`,
      `CREATE MATERIALIZED VIEW public.mv AS SELECT 1;`,
      `ALTER VIEW public.v SET (fillfactor = 70);`,
      `ALTER MATERIALIZED VIEW public.mv SET (fillfactor = 70);`,
    ].join('\n'),
  );

  assert.equal(model.tables.length, 0);
  assert.deepEqual(
    diagnostics
      .map((diagnostic) => diagnostic.message)
      .filter((message) => message.startsWith('skipped ALTER')),
    ['skipped ALTER VIEW public.v', 'skipped ALTER MATERIALIZED VIEW public.mv'],
  );
});

test('keeps SET TABLESPACE outside the imported storage parameters', async () => {
  const { table, diagnostics } = await importedTable(
    [
      `CREATE TABLE public.t (id integer) WITH (fillfactor = 70);`,
      `ALTER TABLE public.t SET TABLESPACE pg_default;`,
    ].join('\n'),
  );

  assert.deepEqual(table.storageParameters, { fillfactor: '70' });
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!.message, /AT_SetTableSpace/);
  assert.equal(diagnostics[0]!.kind, 'skip');
});

// ---- Programmable objects: functions, procedures, triggers, and rules travel the model ----

/** The 1-based source position of `needle` in a dump string, as the importer reports it. */
const sourceAt = (text: string, needle: string) => {
  const offset = text.indexOf(needle);
  assert.ok(offset >= 0, `the dump contains ${needle}`);
  const before = text.slice(0, offset);
  const lineStart = before.lastIndexOf('\n') + 1;
  return { offset, line: before.split('\n').length, column: offset - lineStart + 1 };
};

test('imports functions and procedures with normalized options, parameters, and opaque bodies', async () => {
  const dump = [
    `CREATE FUNCTION app.add(a integer, b integer DEFAULT (1 + 2)) RETURNS integer LANGUAGE sql IMMUTABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 50 SET search_path TO app, public AS $$ SELECT a + b $$;`,
    `CREATE PROCEDURE app.touch(INOUT row_id bigint) LANGUAGE plpgsql AS 'BEGIN row_id := row_id + 1; END;';`,
    `CREATE FUNCTION app.pairs() RETURNS TABLE (left integer, right text) LANGUAGE sql AS $$SELECT 1, 'x'$$;`,
    `CREATE FUNCTION app.textual(label text, at date, payload public.custom) RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
    `CREATE FUNCTION app.c_func() RETURNS integer AS 'obj_file', 'link_symbol' LANGUAGE c;`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.routines, [
    {
      schema: 'app',
      name: 'add',
      args: ['pg_catalog.int4', 'pg_catalog.int4'],
      kind: 'function',
      parameters: [
        { mode: 'in', name: 'a', type: 'integer' },
        { mode: 'in', name: 'b', type: 'integer', default: '(1 + 2)' },
      ],
      body: '$$ SELECT a + b $$',
      bodyKind: 'as',
      language: 'sql',
      volatility: 'immutable',
      strict: true,
      security: 'definer',
      parallel: 'safe',
      cost: 50,
      set: { search_path: 'app, public' },
      returnType: 'integer',
    },
    {
      schema: 'app',
      name: 'c_func',
      args: [],
      kind: 'function',
      body: "'obj_file','link_symbol'",
      bodyKind: 'as',
      language: 'c',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
      returnType: 'integer',
    },
    {
      schema: 'app',
      name: 'pairs',
      args: [],
      kind: 'function',
      parameters: [
        { mode: 'table', name: 'left', type: 'integer' },
        { mode: 'table', name: 'right', type: 'text' },
      ],
      body: "$$SELECT 1, 'x'$$",
      bodyKind: 'as',
      language: 'sql',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
      returnType: 'TABLE(left integer,right text)',
    },
    {
      schema: 'app',
      name: 'textual',
      args: ['pg_catalog.text', 'pg_catalog.date', 'public.custom'],
      kind: 'function',
      parameters: [
        { mode: 'in', name: 'label', type: 'text' },
        { mode: 'in', name: 'at', type: 'date' },
        { mode: 'in', name: 'payload', type: 'public.custom' },
      ],
      body: '$$SELECT 1$$',
      bodyKind: 'as',
      language: 'sql',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
      returnType: 'integer',
    },
    {
      schema: 'app',
      name: 'touch',
      args: ['pg_catalog.int8'],
      kind: 'procedure',
      parameters: [{ mode: 'inout', name: 'row_id', type: 'bigint' }],
      body: "'BEGIN row_id := row_id + 1; END;'",
      bodyKind: 'as',
      language: 'plpgsql',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
    },
  ]);
});

test('normalizes stated default routine options away and keeps explicit replace', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE OR REPLACE FUNCTION app.normalized() RETURNS integer LANGUAGE sql COST 100 AS $$SELECT 1$$;`,
      `CREATE FUNCTION app.kept() RETURNS integer LANGUAGE sql COST 7 AS $$SELECT 1$$;`,
      `CREATE FUNCTION app.setof() RETURNS SETOF integer LANGUAGE sql ROWS 1000 AS $$SELECT 1$$;`,
      `CREATE FUNCTION app.setof_rows() RETURNS SETOF integer LANGUAGE sql ROWS 5 AS $$SELECT 1$$;`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  const byName = new Map((model.routines ?? []).map((routine) => [routine.name, routine]));
  const routine = (name: string) => {
    const found = byName.get(name);
    assert.ok(found, `the ${name} routine imports`);
    return found;
  };
  assert.equal(routine('normalized').replace, true);
  assert.equal('cost' in routine('normalized'), false);
  assert.equal(routine('kept').cost, 7);
  assert.equal('rows' in routine('setof'), false);
  assert.equal(routine('setof_rows').rows, 5);
  assert.deepEqual(
    ['normalized', 'kept', 'setof', 'setof_rows'].map((name) => routine(name).volatility),
    ['volatile', 'volatile', 'volatile', 'volatile'],
  );
});

test('keeps SETOF in the return type and leaves RETURNS TABLE as written', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.rows() RETURNS SETOF integer LANGUAGE sql AS $$SELECT 1$$;`,
      `CREATE FUNCTION app.pairs() RETURNS TABLE (left integer, right text) LANGUAGE sql AS $$SELECT 1, 'x'$$;`,
      `CREATE FUNCTION app.table_named() RETURNS SETOF TABLE_AUDIT LANGUAGE sql AS $$SELECT 1$$;`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  const byName = new Map((model.routines ?? []).map((routine) => [routine.name, routine]));
  assert.equal(byName.get('rows')?.returnType, 'SETOF integer');
  assert.equal(byName.get('pairs')?.returnType, 'TABLE(left integer,right text)');
  assert.equal(byName.get('table_named')?.returnType, 'SETOF TABLE_AUDIT');
});

test('skips a WINDOW function by name, as the catalog read excludes it', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.win() RETURNS integer LANGUAGE sql WINDOW AS $$ SELECT 1 $$;`,
      `CREATE FUNCTION app.plain() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;`,
    ].join('\n'),
  );

  assert.deepEqual(
    (model.routines ?? []).map((routine) => routine.name),
    ['plain'],
  );
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.win()',
      message: 'skipped window function app.win()',
    },
  ]);
});

test('imports table-targeted triggers and DO INSTEAD NOTHING rules with their comments', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer, name text);`,
      `CREATE TRIGGER audit AFTER INSERT OR UPDATE OF name ON app.t FOR EACH ROW WHEN (NEW.name IS NOT NULL) EXECUTE FUNCTION app.add();`,
      `CREATE RULE no_delete AS ON DELETE TO app.t DO INSTEAD NOTHING;`,
      `CREATE RULE also_nothing AS ON UPDATE TO app.t DO ALSO NOTHING;`,
      `CREATE RULE instead_nothing AS ON INSERT TO app.t WHERE (NEW.id > 0) DO INSTEAD NOTHING;`,
      `COMMENT ON TRIGGER audit ON app.t IS 'audits';`,
      `COMMENT ON RULE no_delete ON app.t IS 'no deletes';`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.t.also_nothing',
      message:
        'skipped CREATE RULE app.t.also_nothing with no action that is not INSTEAD (PostgreSQL discards it)',
    },
  ]);
  assert.deepEqual(model.triggers, [
    {
      table: { schema: 'app', name: 't' },
      name: 'audit',
      timing: 'after',
      events: ['insert', 'update'],
      level: 'row',
      function: { schema: 'app', name: 'add' },
      columns: ['name'],
      when: 'NEW.name IS NOT NULL',
      comment: 'audits',
    },
  ]);
  assert.deepEqual(model.rules, [
    {
      table: { schema: 'app', name: 't' },
      name: 'instead_nothing',
      event: 'insert',
      where: '(NEW.id > 0)',
    },
    {
      table: { schema: 'app', name: 't' },
      name: 'no_delete',
      event: 'delete',
      comment: 'no deletes',
    },
  ]);
});

test('canonicalizes trigger events to pg_get_triggerdef order', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer, name text);`,
      `CREATE TRIGGER reordered BEFORE UPDATE OR INSERT OR DELETE ON app.t FOR EACH ROW EXECUTE FUNCTION app.f();`,
      `CREATE TRIGGER declared AFTER DELETE OR UPDATE OF name ON app.t FOR EACH ROW EXECUTE FUNCTION app.f();`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  const events = new Map((model.triggers ?? []).map((trigger) => [trigger.name, trigger.events]));
  assert.deepEqual(events.get('reordered'), ['insert', 'delete', 'update']);
  assert.deepEqual(events.get('declared'), ['delete', 'update']);
});

test('skips a rule with no action that is not INSTEAD, as PostgreSQL discards it', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `CREATE RULE also_nothing AS ON INSERT TO app.t DO ALSO NOTHING;`,
      `CREATE RULE bare_nothing AS ON UPDATE TO app.t DO NOTHING;`,
      `CREATE RULE instead_nothing AS ON DELETE TO app.t DO INSTEAD NOTHING;`,
    ].join('\n'),
  );

  assert.deepEqual(
    (model.rules ?? []).map((rule) => rule.name),
    ['instead_nothing'],
  );
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.t.also_nothing',
      message:
        'skipped CREATE RULE app.t.also_nothing with no action that is not INSTEAD (PostgreSQL discards it)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'app.t.bare_nothing',
      message:
        'skipped CREATE RULE app.t.bare_nothing with no action that is not INSTEAD (PostgreSQL discards it)',
    },
  ]);
});

test('refuses unmodeled routine, trigger, and rule forms by name and keeps them unrenderable', async () => {
  const dump = [
    `CREATE FUNCTION app.transform(a integer) RETURNS integer LANGUAGE sql TRANSFORM FOR TYPE integer AS $$SELECT a$$;`,
    `CREATE FUNCTION app.standard(a integer) RETURNS integer LANGUAGE sql RETURN a;`,
    `CREATE TABLE app.t (id integer);`,
    `CREATE RULE guard AS ON INSERT TO app.t DO INSTEAD (INSERT INTO app.t VALUES (1));`,
    `CREATE TRIGGER instead_trg INSTEAD OF INSERT ON app.t FOR EACH ROW EXECUTE FUNCTION app.transform();`,
    `CREATE TRIGGER args_trg AFTER INSERT ON app.t FOR EACH ROW EXECUTE FUNCTION app.transform(1);`,
  ].join('\n');

  const { model, diagnostics } = await importDump(dump);

  const transformDetail =
    'option transform on app.transform(pg_catalog.int4) is not represented yet; the routine is marked unsupported';
  const standardDetail =
    'SQL-standard body on app.standard(pg_catalog.int4) is not represented yet; the routine is marked unsupported';
  const ruleDetail =
    'actions on rule app.t.guard are not represented yet; the rule is marked unsupported';
  const triggerDetail =
    'INSTEAD OF trigger app.t.instead_trg is not represented yet; the trigger is marked unsupported';
  const argsDetail =
    'trigger arguments on app.t.args_trg are not represented yet; the trigger is marked unsupported';
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.transform(pg_catalog.int4)',
      message: transformDetail,
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.standard(pg_catalog.int4)',
      message: standardDetail,
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.t.guard',
      message: ruleDetail,
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.t.instead_trg',
      message: triggerDetail,
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.t.args_trg',
      message: argsDetail,
    },
  ]);

  const routine = (name: string) => {
    const found = model.routines?.find((candidate) => candidate.name === name);
    assert.ok(found, `the ${name} routine imports`);
    return found;
  };
  assert.deepEqual(
    routine('transform').unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'option', detail: transformDetail }],
  );
  assert.deepEqual(
    routine('transform').unsupportedForms?.[0]?.position,
    sourceAt(dump, 'TRANSFORM'),
  );
  assert.deepEqual(
    routine('standard').unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'sql_body', detail: standardDetail }],
  );
  assert.deepEqual(
    model.rules?.[0]?.unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'rule-action', detail: ruleDetail }],
  );
  const trigger = (name: string) => {
    const found = model.triggers?.find((candidate) => candidate.name === name);
    assert.ok(found, `the ${name} trigger imports`);
    return found;
  };
  assert.deepEqual(
    trigger('instead_trg').unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'instead-of', detail: triggerDetail }],
  );
  assert.deepEqual(
    trigger('args_trg').unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'arguments', detail: argsDetail }],
  );
});

test('refuses multi-statement BEGIN ATOMIC function and procedure bodies by name', async () => {
  const dump = [
    `CREATE FUNCTION app.multi() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
    `CREATE PROCEDURE app.multi_proc() LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
    `CREATE OR REPLACE FUNCTION app.replaced() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
  ].join('\n');
  const { model, diagnostics } = await importDump(dump);

  const multiDetail =
    'SQL-standard body on app.multi() is not represented yet; the routine is marked unsupported';
  const procDetail =
    'SQL-standard body on app.multi_proc() is not represented yet; the routine is marked unsupported';
  const replacedDetail =
    'SQL-standard body on app.replaced() is not represented yet; the routine is marked unsupported';
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.multi()',
      message: multiDetail,
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.multi_proc()',
      message: procDetail,
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.replaced()',
      message: replacedDetail,
    },
  ]);

  const routine = (name: string) => {
    const found = model.routines?.find((candidate) => candidate.name === name);
    assert.ok(found, `the ${name} routine imports`);
    return found;
  };
  const multi = routine('multi');
  assert.equal(multi.kind, 'function');
  assert.equal(multi.body, '');
  assert.equal(multi.bodyKind, 'as');
  assert.equal(multi.language, 'sql');
  assert.equal(multi.returnType, 'integer');
  assert.deepEqual(
    multi.unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'sql_body', detail: multiDetail }],
  );
  const multiProc = routine('multi_proc');
  assert.equal(multiProc.kind, 'procedure');
  assert.equal(multiProc.body, '');
  assert.equal(multiProc.bodyKind, 'as');
  assert.equal(multiProc.language, 'sql');
  assert.equal(multiProc.returnType, undefined);
  assert.deepEqual(
    multiProc.unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'sql_body', detail: procDetail }],
  );
  const replaced = routine('replaced');
  assert.equal(replaced.replace, true);
  assert.deepEqual(
    replaced.unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'sql_body', detail: replacedDetail }],
  );
  assert.equal(
    diagnostics.some((diagnostic) => diagnostic.kind === 'error'),
    false,
    'multi-statement BEGIN ATOMIC must not surface a parse failure',
  );
});

test('refuses a CASE expression inside a BEGIN ATOMIC body with the same named refusal', async () => {
  const dump = [
    `CREATE FUNCTION app.chooser() RETURNS integer LANGUAGE sql`,
    `BEGIN ATOMIC SELECT CASE WHEN true THEN 1 ELSE 2 END; SELECT 2; END;`,
  ].join('\n');
  const { model, diagnostics } = await importDump(dump);

  const detail =
    'SQL-standard body on app.chooser() is not represented yet; the routine is marked unsupported';
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'app.chooser()', message: detail },
  ]);
  const routine = model.routines?.[0];
  assert.ok(routine, 'the refused routine draft imports');
  assert.equal(routine.body, '');
  assert.equal(routine.bodyKind, 'as');
  assert.deepEqual(
    routine.unsupportedForms?.map(({ form, detail: refused }) => ({ form, refused })),
    [{ form: 'sql_body', refused: detail }],
  );
});

test('imports BEGIN ATOMIC inside an AS dollar-quoted body as an opaque AS body', async () => {
  const dump = [
    `CREATE FUNCTION app.opaque() RETURNS integer LANGUAGE sql`,
    `AS $$BEGIN ATOMIC SELECT 1; SELECT 2; END;$$;`,
  ].join('\n');
  const { model, diagnostics } = await importDump(dump);

  assert.deepEqual(diagnostics, []);
  const routine = model.routines?.[0];
  assert.ok(routine, 'the routine imports');
  assert.equal(routine.body, '$$BEGIN ATOMIC SELECT 1; SELECT 2; END;$$');
  assert.equal(routine.bodyKind, 'as');
  assert.equal(routine.language, 'sql');
  assert.equal(routine.unsupportedForms, undefined);
});

test('refuses a rule whose target relation is not a modeled table', async () => {
  const dump = [
    `CREATE VIEW app.v AS SELECT 1;`,
    `CREATE RULE on_view AS ON INSERT TO app.v DO INSTEAD NOTHING;`,
  ].join('\n');
  const { model, diagnostics } = await importDump(dump);

  const detail = 'rule app.v.on_view targets view app.v, which is not a modeled table';
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    { kind: 'flag', code: 'unsupported-attribute', object: 'app.v.on_view', message: detail },
  ]);
  assert.deepEqual(
    model.rules?.[0]?.unsupportedForms?.map(({ form, detail: refused }) => ({ form, refused })),
    [{ form: 'view-target', refused: detail }],
  );
});

test('normalizes routine privileges to the one privilege a routine has', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.all_priv() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `GRANT ALL ON FUNCTION app.all_priv() TO app_user;`,
      `CREATE FUNCTION app.explicit() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `GRANT EXECUTE ON FUNCTION app.explicit() TO app_user;`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  const byName = new Map((model.routines ?? []).map((routine) => [routine.name, routine]));
  assert.deepEqual(byName.get('all_priv')?.privileges, [
    { grantee: 'app_user', privileges: ['execute'], action: 'grant' },
  ]);
  assert.deepEqual(byName.get('all_priv')?.privileges, byName.get('explicit')?.privileges);
});

test('an owner EXECUTE revoke is carried as a marker like PUBLIC’s', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.f() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `ALTER FUNCTION app.f() OWNER TO app;`,
      `REVOKE ALL ON FUNCTION app.f() FROM PUBLIC;`,
      `REVOKE ALL ON FUNCTION app.f() FROM app;`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.routines?.[0]?.privileges, [
    { grantee: 'PUBLIC', privileges: ['execute'], action: 'revoke' },
    { grantee: 'app', privileges: ['execute'], action: 'revoke' },
  ]);
});

test('applies routine comments, owners, grants, and explicit PUBLIC revokes', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE TABLE app.t (id integer);`,
      `CREATE FUNCTION app.f(a integer) RETURNS integer LANGUAGE sql AS $$SELECT a$$;`,
      `COMMENT ON FUNCTION app.f(integer) IS 'ef';`,
      `ALTER FUNCTION app.f(integer) OWNER TO app;`,
      `GRANT EXECUTE ON FUNCTION app.f(integer) TO app_user;`,
      `REVOKE ALL ON FUNCTION app.f(integer) FROM PUBLIC;`,
      `CREATE FUNCTION app.gone() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `DROP FUNCTION app.gone();`,
      `CREATE TRIGGER trg AFTER INSERT ON app.t FOR EACH ROW EXECUTE FUNCTION app.f();`,
      `COMMENT ON TRIGGER trg ON app.t IS 'tee';`,
      `DROP TRIGGER trg ON app.t;`,
      `CREATE RULE r AS ON INSERT TO app.t DO INSTEAD NOTHING;`,
      `COMMENT ON RULE r ON app.t IS 'ar';`,
      `DROP RULE r ON app.t;`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.routines, [
    {
      schema: 'app',
      name: 'f',
      args: ['pg_catalog.int4'],
      kind: 'function',
      parameters: [{ mode: 'in', name: 'a', type: 'integer' }],
      body: '$$SELECT a$$',
      bodyKind: 'as',
      language: 'sql',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
      returnType: 'integer',
      owner: 'app',
      privileges: [
        { grantee: 'PUBLIC', privileges: ['execute'], action: 'revoke' },
        { grantee: 'app_user', privileges: ['execute'], action: 'grant' },
      ],
      comment: 'ef',
    },
  ]);
  // The dropped trigger and rule leave no array behind.
  assert.equal('triggers' in model, false);
  assert.equal('rules' in model, false);
});

test('a grant after a PUBLIC revoke cancels the revoke marker', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.f() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `REVOKE EXECUTE ON FUNCTION app.f() FROM PUBLIC;`,
      `GRANT EXECUTE ON FUNCTION app.f() TO PUBLIC;`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.routines?.[0]?.privileges, [
    { grantee: 'PUBLIC', privileges: ['execute'], action: 'grant' },
  ]);
});

test('a PUBLIC revoke after a PUBLIC grant keeps the revoke marker', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.f() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `GRANT EXECUTE ON FUNCTION app.f() TO PUBLIC;`,
      `REVOKE EXECUTE ON FUNCTION app.f() FROM PUBLIC;`,
    ].join('\n'),
  );

  // The explicit grant is gone and PUBLIC's implicit EXECUTE is revoked: only the marker
  // can reproduce the final state.
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(model.routines?.[0]?.privileges, [
    { grantee: 'PUBLIC', privileges: ['execute'], action: 'revoke' },
  ]);
});

test('a later CREATE OR REPLACE keeps metadata set on the replaced routine', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.f() RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `COMMENT ON FUNCTION app.f() IS 'kept';`,
      `ALTER FUNCTION app.f() OWNER TO app;`,
      `GRANT EXECUTE ON FUNCTION app.f() TO app_user;`,
      `CREATE OR REPLACE FUNCTION app.f() RETURNS integer LANGUAGE sql AS $$SELECT 2$$;`,
    ].join('\n'),
  );

  assert.deepEqual(diagnostics, []);
  const found = model.routines?.[0];
  assert.equal(found?.body, '$$SELECT 2$$');
  assert.equal(found?.comment, 'kept');
  assert.equal(found?.owner, 'app');
  assert.deepEqual(found?.privileges, [
    { grantee: 'app_user', privileges: ['execute'], action: 'grant' },
  ]);
});

test('refuses OR REPLACE that renames an input argument or changes OUT names', async () => {
  const { model, diagnostics } = await importDump(
    [
      `CREATE FUNCTION app.renamed(first integer) RETURNS integer LANGUAGE sql AS $$SELECT first$$;`,
      `CREATE OR REPLACE FUNCTION app.renamed(second integer) RETURNS integer LANGUAGE sql AS $$SELECT second$$;`,
      `CREATE FUNCTION app.outs(OUT a integer, OUT b text) RETURNS record LANGUAGE sql AS $$SELECT 1, 'x'$$;`,
      `CREATE OR REPLACE FUNCTION app.outs(OUT c integer, OUT d text) RETURNS record LANGUAGE sql AS $$SELECT 2, 'y'$$;`,
      `CREATE FUNCTION app.allowed(integer) RETURNS integer LANGUAGE sql AS $$SELECT 1$$;`,
      `CREATE OR REPLACE FUNCTION app.allowed(value integer) RETURNS integer LANGUAGE sql AS $$SELECT value$$;`,
    ].join('\n'),
  );

  const renameDetail =
    'CREATE OR REPLACE FUNCTION app.renamed(pg_catalog.int4) cannot rename input argument "first" to "second"; the routine is marked unsupported';
  const outDetail =
    'CREATE OR REPLACE FUNCTION app.outs() cannot change OUT parameter names; the routine is marked unsupported';
  assert.deepEqual(diagnostics.map(describeDiagnostic), [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.renamed(pg_catalog.int4)',
      message: renameDetail,
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.outs()',
      message: outDetail,
    },
  ]);

  const byName = new Map((model.routines ?? []).map((routine) => [routine.name, routine]));
  assert.deepEqual(
    byName.get('renamed')?.unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'argument-rename', detail: renameDetail }],
  );
  assert.deepEqual(
    byName.get('outs')?.unsupportedForms?.map(({ form, detail }) => ({ form, detail })),
    [{ form: 'out-name-change', detail: outDetail }],
  );
  // The refused definition still wins (last definition), and a legal name addition is no refusal.
  assert.deepEqual(
    byName.get('outs')?.parameters?.map((parameter) => parameter.name),
    ['c', 'd'],
  );
  assert.equal(byName.get('allowed')?.unsupportedForms, undefined);
  assert.deepEqual(byName.get('allowed')?.parameters, [
    { mode: 'in', name: 'value', type: 'integer' },
  ]);
});
