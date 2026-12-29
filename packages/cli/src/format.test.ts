import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  Change,
  CheckConstraint,
  Column,
  CommentTarget,
  ForeignKey,
  Hazard,
  Identity,
  IdentityChange,
  Index,
  Plan,
  Policy,
  PrimaryKey,
  Routine,
  Step,
  Table,
  TableChange,
  UniqueConstraint,
} from '@schemamill/core';

import { formatChanges, formatHazards, formatPlan } from './format.ts';

/**
 * Tests for the CLI renderings: the converted-bound wording on a sequence or identity type
 * conversion, where the diff reports the value in effect after the engine's conversion rather
 * than the as-written baseline value; the identity change lines; the identity plan steps and
 * the plan header's one-transaction wording; the comment change and comment step lines; and
 * the hazard clauses.
 */

test('a converted sequence bound prints with the converted mark', () => {
  const changes: readonly Change[] = [
    {
      kind: 'sequence-changed',
      sequence: { schema: 'public', name: 's' },
      changes: [
        { field: 'dataType', before: 'integer', after: 'bigint' },
        { field: 'maxValue', before: '9223372036854775807', after: '2147483647', converted: true },
      ],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ sequence public.s',
      '    data type integer → bigint',
      '    max value 9223372036854775807 (converted) → 2147483647',
      '',
    ].join('\n'),
  );
});

test('an as-written sequence bound prints without the converted mark', () => {
  const changes: readonly Change[] = [
    {
      kind: 'sequence-changed',
      sequence: { schema: 'public', name: 's' },
      changes: [
        { field: 'minValue', before: '-2147483648', after: '-100' },
        { field: 'maxValue', before: '2147483647', after: '100' },
      ],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ sequence public.s',
      '    min value -2147483648 → -100',
      '    max value 2147483647 → 100',
      '',
    ].join('\n'),
  );
});

test('a removed default-privilege scope prints as a minus line', () => {
  const scope = {
    roles: ['postgres'],
    objectType: 'table' as const,
    kind: 'grant' as const,
    grants: [{ grantee: 'app_user', privileges: 'ALL' as const }],
  };
  const changes: readonly Change[] = [
    { kind: 'default-privileges-changed', before: [scope], after: [] },
  ];

  assert.equal(
    formatChanges(changes),
    ['~ default privileges', '    - grant for postgres on tables: app_user: ALL', ''].join('\n'),
  );
});

test('an identity change prints after the column fields, one sub-line per field', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'users' },
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'type', before: 'integer', after: 'bigint' }],
          identity: {
            kind: 'changed',
            fields: [
              { field: 'generated', before: 'always', after: 'by default' },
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
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ table public.users',
      '    ~ column id: type integer → bigint',
      '        identity: GENERATED ALWAYS → BY DEFAULT',
      '        identity: max value 9223372036854775807 (converted) → 2147483647',
      '',
    ].join('\n'),
  );
});

test('identity additions, removals, and recreations print as marker lines', () => {
  const descriptor: Identity = {
    generated: 'always',
    increment: '1',
    minValue: '1',
    maxValue: '9223372036854775807',
    start: '1',
    cache: '1',
    cycle: false,
  };
  const change = (identity: IdentityChange): Change => ({
    kind: 'table-changed',
    table: { schema: 'public', name: 'users' },
    changes: [{ kind: 'column-changed', name: 'id', fields: [], identity }],
  });

  assert.equal(
    formatChanges([change({ kind: 'added', identity: descriptor })]),
    ['~ table public.users', '    ~ column id: identity: added', ''].join('\n'),
  );
  assert.equal(
    formatChanges([change({ kind: 'removed', identity: descriptor })]),
    ['~ table public.users', '    ~ column id: identity: removed', ''].join('\n'),
  );
  assert.equal(
    formatChanges([change({ kind: 'recreated', identity: descriptor })]),
    ['~ table public.users', '    ~ column id: identity: recreated', ''].join('\n'),
  );
});

test('identity plan steps print the column and the changed options', () => {
  const descriptor: Identity = {
    generated: 'always',
    increment: '1',
    minValue: '1',
    maxValue: '2147483647',
    start: '1',
    cache: '1',
    cycle: false,
  };
  const plan: Plan = {
    steps: [
      {
        kind: 'add-identity',
        table: { schema: 'public', name: 'users' },
        name: 'id',
        identity: descriptor,
      },
      {
        kind: 'alter-identity',
        table: { schema: 'public', name: 'users' },
        name: 'id',
        fields: [{ field: 'increment', before: '1', after: '2' }],
      },
      { kind: 'drop-identity', table: { schema: 'public', name: 'users' }, name: 'id' },
    ],
    groups: [{ start: 0, end: 3, transactional: true }],
  };

  assert.equal(
    formatPlan(plan),
    [
      '3 steps in one transaction:',
      ' 1. add-identity    public.users.id',
      ' 2. alter-identity  public.users.id: increment 1 → 2',
      ' 3. drop-identity   public.users.id',
      '',
    ].join('\n'),
  );
});

test('a one-step plan names its single transaction in the singular', () => {
  const plan: Plan = {
    steps: [{ kind: 'drop-table', table: { schema: 'public', name: 'gone' } }],
    groups: [{ start: 0, end: 1, transactional: true }],
  };

  assert.equal(
    formatPlan(plan),
    ['1 step in one transaction:', ' 1. drop-table  public.gone', ''].join('\n'),
  );
});

test('a single standalone step says it runs outside a transaction', () => {
  const plan: Plan = {
    steps: [{ kind: 'drop-table', table: { schema: 'public', name: 'a' } }],
    groups: [{ start: 0, end: 1, transactional: false }],
  };

  assert.equal(
    formatPlan(plan),
    ['1 step outside a transaction:', ' 1. drop-table  public.a', ''].join('\n'),
  );
});

test('an empty plan still says there are no changes', () => {
  assert.equal(formatPlan({ steps: [], groups: [] }), 'No changes.\n');
});

test('a multi-group plan names each group and numbers its steps continuously', () => {
  const plan: Plan = {
    steps: [
      { kind: 'drop-table', table: { schema: 'public', name: 'a' } },
      {
        kind: 'drop-index-concurrently',
        owner: { kind: 'table', table: { schema: 'public', name: 'a' } },
        index: { name: 'a_id_idx', unique: false, columns: ['id'] },
      },
      { kind: 'drop-table', table: { schema: 'public', name: 'b' } },
      {
        kind: 'create-index-concurrently',
        owner: { kind: 'table', table: { schema: 'public', name: 'b' } },
        index: { name: 'b_id_idx', unique: false, columns: ['id'] },
      },
    ],
    groups: [
      { start: 0, end: 1, transactional: true },
      { start: 1, end: 2, transactional: false },
      { start: 2, end: 3, transactional: true },
      { start: 3, end: 4, transactional: false },
    ],
  };

  assert.equal(
    formatPlan(plan),
    [
      '4 steps in 4 groups:',
      '  group 1 of 4:',
      '    1. drop-table                 public.a',
      '  group 2 of 4 (standalone):',
      '    2. drop-index-concurrently    public.a: index a_id_idx (id)',
      '  group 3 of 4:',
      '    3. drop-table                 public.b',
      '  group 4 of 4 (standalone):',
      '    4. create-index-concurrently  public.b: index b_id_idx (id)',
      '',
    ].join('\n'),
  );
});

test('added and removed columns and added tables surface an identity column', () => {
  const always: Identity = {
    generated: 'always',
    increment: '1',
    minValue: '1',
    maxValue: '2147483647',
    start: '1',
    cache: '1',
    cycle: false,
  };
  const byDefault: Identity = { ...always, generated: 'by default' };

  const changes: readonly Change[] = [
    {
      kind: 'table-added',
      table: {
        schema: 'public',
        name: 'added',
        columns: [{ name: 'id', type: 'integer', notNull: true, identity: byDefault }],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'kept' },
      changes: [
        {
          kind: 'column-added',
          column: { name: 'fresh', type: 'integer', notNull: true, identity: always },
        },
        {
          kind: 'column-removed',
          column: { name: 'gone', type: 'integer', notNull: true, identity: always },
        },
      ],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '+ table public.added',
      '    id integer NOT NULL identity: GENERATED BY DEFAULT',
      '',
      '~ table public.kept',
      '    + column fresh integer NOT NULL identity: GENERATED ALWAYS',
      '    - column gone integer NOT NULL identity: GENERATED ALWAYS',
      '',
    ].join('\n'),
  );
});

test('column attribute changes print the collation, storage, and compression samples', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'users' },
      changes: [
        {
          kind: 'column-changed',
          name: 'label',
          fields: [
            { field: 'collation', after: 'pg_catalog."C"' },
            { field: 'storage', before: 'extended' },
            { field: 'compression', after: 'lz4' },
          ],
        },
      ],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ table public.users',
      '    ~ column label: collation (none) → pg_catalog."C", storage extended → (none), compression (none) → lz4',
      '',
    ].join('\n'),
  );
});

test('a persistence change prints the effective words in both directions', () => {
  const toUnlogged: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'users' },
      changes: [{ kind: 'persistence-changed', after: 'unlogged' }],
    },
  ];

  assert.equal(
    formatChanges(toUnlogged),
    ['~ table public.users', '    persistence logged → unlogged', ''].join('\n'),
  );

  const toLogged: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'users' },
      changes: [{ kind: 'persistence-changed', before: 'unlogged' }],
    },
  ];

  assert.equal(
    formatChanges(toLogged),
    ['~ table public.users', '    persistence unlogged → logged', ''].join('\n'),
  );
});

test('an alter-persistence step prints the target persistence, absent reading logged', () => {
  const plan: Plan = {
    steps: [
      {
        kind: 'alter-persistence',
        table: { schema: 'public', name: 'users' },
        persistence: 'unlogged',
      },
      { kind: 'alter-persistence', table: { schema: 'public', name: 'audit' } },
    ],
    groups: [{ start: 0, end: 2, transactional: true }],
  };

  assert.equal(
    formatPlan(plan),
    [
      '2 steps in one transaction:',
      ' 1. alter-persistence  public.users: persistence unlogged',
      ' 2. alter-persistence  public.audit: persistence logged',
      '',
    ].join('\n'),
  );
});

test('added and removed columns print their attributes before the constraints', () => {
  const attributed: Column = {
    name: 'label',
    type: 'text',
    notNull: true,
    default: "'x'",
    collation: 'pg_catalog."C"',
    storage: 'extended',
    compression: 'lz4',
  };

  const changes: readonly Change[] = [
    {
      kind: 'table-added',
      table: {
        schema: 'public',
        name: 'users',
        columns: [attributed],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
        persistence: 'unlogged',
      },
    },
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'kept' },
      changes: [{ kind: 'column-added', column: attributed }],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '+ table public.users',
      '    label text collation pg_catalog."C" storage extended compression lz4 NOT NULL DEFAULT \'x\'',
      '',
      '~ table public.kept',
      '    + column label text collation pg_catalog."C" storage extended compression lz4 NOT NULL DEFAULT \'x\'',
      '',
    ].join('\n'),
  );
});

test('constraint and index plan steps print the table and the constrained member', () => {
  const plan: Plan = {
    steps: [
      {
        kind: 'drop-index',
        owner: { kind: 'table', table: { schema: 'public', name: 'users' } },
        index: { name: 'users_email_idx', unique: false, columns: ['email'] },
      },
      {
        kind: 'drop-index-concurrently',
        owner: { kind: 'table', table: { schema: 'public', name: 'users' } },
        index: { name: 'users_age_idx', unique: false, columns: ['age'] },
      },
      {
        kind: 'drop-check-constraint',
        table: { schema: 'public', name: 'users' },
        checkConstraint: { name: 'users_age_check', expression: 'age >= 18' },
      },
      {
        kind: 'drop-unique-constraint',
        table: { schema: 'public', name: 'users' },
        uniqueConstraint: { name: 'users_email_key', columns: ['email'] },
      },
      {
        kind: 'add-unique-constraint',
        table: { schema: 'public', name: 'users' },
        uniqueConstraint: { columns: ['nickname'] },
      },
      {
        kind: 'add-check-constraint',
        table: { schema: 'public', name: 'users' },
        checkConstraint: { expression: 'age >= 0' },
      },
      {
        kind: 'create-index',
        owner: { kind: 'table', table: { schema: 'public', name: 'users' } },
        index: { name: 'users_name_idx', unique: false, columns: ['name'] },
      },
      {
        kind: 'create-index-concurrently',
        owner: { kind: 'table', table: { schema: 'public', name: 'users' } },
        index: { name: 'users_name_idx_v2', unique: true, columns: ['name'] },
      },
    ],
    groups: [
      { start: 0, end: 1, transactional: true },
      { start: 1, end: 2, transactional: false },
      { start: 2, end: 7, transactional: true },
      { start: 7, end: 8, transactional: false },
    ],
  };

  assert.equal(
    formatPlan(plan),
    [
      '8 steps in 4 groups:',
      '  group 1 of 4:',
      '    1. drop-index                 public.users: index users_email_idx (email)',
      '  group 2 of 4 (standalone):',
      '    2. drop-index-concurrently    public.users: index users_age_idx (age)',
      '  group 3 of 4:',
      '    3. drop-check-constraint      public.users: check constraint users_age_check CHECK (age >= 18)',
      '    4. drop-unique-constraint     public.users: unique constraint users_email_key (email)',
      '    5. add-unique-constraint      public.users: unique constraint (nickname)',
      '    6. add-check-constraint       public.users: check constraint CHECK (age >= 0)',
      '    7. create-index               public.users: index users_name_idx (name)',
      '  group 4 of 4 (standalone):',
      '    8. create-index-concurrently  public.users: unique index users_name_idx_v2 (name)',
      '',
    ].join('\n'),
  );
});

test('materialized-view index change lines print the owning matview identity', () => {
  const owner = {
    kind: 'materialized-view' as const,
    view: { schema: 'app', name: 'account_totals' },
  };
  const changes: readonly Change[] = [
    {
      kind: 'view-index-removed',
      owner,
      index: { name: 'totals_old_idx', unique: false, columns: ['id'] },
    },
    {
      kind: 'view-index-added',
      owner,
      index: { name: 'totals_new_idx', unique: true, columns: ['email'] },
    },
    {
      kind: 'view-index-changed',
      owner,
      before: { name: 'totals_changed_idx', unique: false, columns: ['id'] },
      after: { name: 'totals_changed_idx', unique: true, columns: ['email'] },
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '- index app.account_totals: index totals_old_idx (id)',
      '',
      '+ index app.account_totals: unique index totals_new_idx (email)',
      '',
      '~ index app.account_totals totals_changed_idx: unique false → true, columns (id) → (email)',
      '',
    ].join('\n'),
  );
});

test('materialized-view index plan steps print the owning matview identity', () => {
  const owner = {
    kind: 'materialized-view' as const,
    view: { schema: 'app', name: 'account_totals' },
  };
  const plan: Plan = {
    steps: [
      {
        kind: 'drop-index',
        owner,
        index: { name: 'totals_old_idx', unique: false, columns: ['id'] },
      },
      {
        kind: 'drop-index-concurrently',
        owner,
        index: { name: 'totals_old_c_idx', unique: false, columns: ['id'] },
      },
      {
        kind: 'create-index',
        owner,
        index: { name: 'totals_new_idx', unique: true, columns: ['email'] },
      },
      {
        kind: 'create-index-concurrently',
        owner,
        index: { name: 'totals_new_c_idx', unique: false, columns: ['email'] },
      },
    ],
    groups: [
      { start: 0, end: 2, transactional: true },
      { start: 2, end: 4, transactional: false },
    ],
  };

  assert.equal(
    formatPlan(plan),
    [
      '4 steps in 2 groups:',
      '  group 1 of 2:',
      '    1. drop-index                 app.account_totals: index totals_old_idx (id)',
      '    2. drop-index-concurrently    app.account_totals: index totals_old_c_idx (id)',
      '  group 2 of 2 (standalone):',
      '    3. create-index               app.account_totals: unique index totals_new_idx (email)',
      '    4. create-index-concurrently  app.account_totals: index totals_new_c_idx (email)',
      '',
    ].join('\n'),
  );
});

test('constraint and index member changes print in the diff vocabulary', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'users' },
      changes: [
        {
          kind: 'unique-constraint-removed',
          uniqueConstraint: { name: 'users_email_key', columns: ['email'] },
        },
        {
          kind: 'unique-constraint-added',
          uniqueConstraint: { columns: ['nickname'] },
        },
        {
          kind: 'unique-constraint-changed',
          before: { name: 'users_name_key', columns: ['name'] },
          after: { name: 'users_name_key_v2', columns: ['name'] },
        },
        {
          kind: 'check-constraint-removed',
          checkConstraint: { name: 'users_age_check', expression: 'age >= 18' },
        },
        {
          kind: 'check-constraint-added',
          checkConstraint: { expression: 'age >= 0' },
        },
        {
          kind: 'check-constraint-changed',
          before: { name: 'users_note_check', expression: "note <> ''" },
          after: { expression: "note <> ''" },
        },
        {
          kind: 'index-removed',
          index: { name: 'users_age_idx', unique: false, columns: ['age'] },
        },
        {
          kind: 'index-added',
          index: { unique: true, columns: ['nickname'] },
        },
        {
          kind: 'index-changed',
          before: { name: 'users_email_idx', unique: false, columns: ['email'] },
          after: { name: 'users_email_idx', unique: true, columns: ['email', 'id'] },
        },
      ],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ table public.users',
      '    - unique constraint users_email_key (email)',
      '    + unique constraint (nickname)',
      '    ~ unique constraint (name): name users_name_key → users_name_key_v2',
      '    - check constraint users_age_check CHECK (age >= 18)',
      '    + check constraint CHECK (age >= 0)',
      "    ~ check constraint (note <> ''): name users_note_check → (none)",
      '    - index users_age_idx (age)',
      '    + unique index (nickname)',
      '    ~ index users_email_idx: unique false → true, columns (email) → (email, id)',
      '',
    ].join('\n'),
  );
});

test('constraint attribute changes print their enforcement and deferrability', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'users' },
      changes: [
        {
          kind: 'primary-key-changed',
          before: { columns: ['id'] },
          after: { columns: ['id'], deferrable: true, initiallyDeferred: true },
        },
        {
          kind: 'primary-key-changed',
          before: { name: 'u_pkey', columns: ['id'] },
          after: { name: 'u_pkey', columns: ['id', 'org_id'] },
        },
        {
          kind: 'primary-key-changed',
          before: { columns: ['id'], deferrable: false },
          after: { columns: ['id'], deferrable: true },
        },
        {
          kind: 'unique-constraint-changed',
          before: { columns: ['email'] },
          after: { columns: ['email'], deferrable: true },
        },
        {
          kind: 'unique-constraint-changed',
          before: { name: 'u1', columns: ['email'], deferrable: true },
          after: { name: 'u2', columns: ['email'] },
        },
        {
          kind: 'check-constraint-changed',
          before: { expression: 'x > 0' },
          after: { name: 'c2', expression: 'x > 0', enforcement: 'not-enforced' },
        },
        {
          kind: 'foreign-key-changed',
          before: {
            columns: ['team_id'],
            referencedTable: { schema: 'public', name: 'teams' },
            referencedColumns: ['id'],
            enforcement: 'not-valid',
          },
          after: {
            name: 'fk2',
            columns: ['team_id'],
            referencedTable: { schema: 'public', name: 'teams' },
            referencedColumns: ['id'],
            enforcement: 'not-enforced',
            deferrable: true,
            initiallyDeferred: true,
          },
        },
        {
          kind: 'foreign-key-changed',
          before: {
            columns: ['team_id'],
            referencedTable: { schema: 'public', name: 'teams' },
            referencedColumns: ['id'],
            onDelete: 'RESTRICT',
          },
          after: {
            columns: ['team_id'],
            referencedTable: { schema: 'public', name: 'teams' },
            referencedColumns: ['id'],
            onDelete: 'CASCADE',
          },
        },
      ],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ table public.users',
      '    ~ primary key (id) → (id): deferrable (none) → true, initially deferred (none) → true',
      '    ~ primary key u_pkey (id) → u_pkey (id, org_id)',
      '    ~ primary key (id) → (id): deferrable false → true',
      '    ~ unique constraint (email): name (none) → (none), deferrable (none) → true',
      '    ~ unique constraint (email): name u1 → u2, deferrable true → (none)',
      '    ~ check constraint (x > 0): name (none) → c2, enforcement (none) → not-enforced',
      '    ~ foreign key (team_id) → public.teams: name (none) → fk2, enforcement not-valid → not-enforced, deferrable (none) → true, initially deferred (none) → true',
      '    ~ foreign key (team_id) → public.teams: on delete RESTRICT → CASCADE',
      '',
    ].join('\n'),
  );
});

test('added and removed tables list their constraints and indexes', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-added',
      table: {
        schema: 'public',
        name: 'added',
        columns: [{ name: 'id', type: 'integer', notNull: true }],
        primaryKey: { name: 'added_pkey', columns: ['id'] },
        foreignKeys: [],
        uniqueConstraints: [{ name: 'added_code_key', columns: ['code'] }],
        checkConstraints: [{ name: 'added_code_check', expression: "code <> ''" }],
        indexes: [{ name: 'added_code_idx', unique: true, columns: ['code'] }],
        policies: [],
      },
    },
    {
      kind: 'table-removed',
      table: {
        schema: 'public',
        name: 'gone',
        columns: [{ name: 'id', type: 'integer', notNull: true }],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [{ name: 'gone_id_idx', unique: false, columns: ['id'] }],
        policies: [],
      },
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '+ table public.added',
      '    id integer NOT NULL',
      '    primary key added_pkey (id)',
      '    unique constraint added_code_key (code)',
      "    check constraint added_code_check CHECK (code <> '')",
      '    unique index added_code_idx (code)',
      '',
      '- table public.gone',
      '    id integer NOT NULL',
      '    index gone_id_idx (id)',
      '',
    ].join('\n'),
  );
});

test('a generated column and table storage parameters print in model payloads', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-added',
      table: {
        schema: 'public',
        name: 'events',
        columns: [
          { name: 'id', type: 'integer', notNull: true },
          {
            name: 'derived',
            type: 'integer',
            notNull: false,
            generated: { expression: 'abs(id)', stored: true },
          },
        ],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
        storageParameters: { fillfactor: '80', autovacuum_enabled: 'false' },
      },
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '+ table public.events',
      '    id integer NOT NULL',
      '    derived integer generated AS (abs(id)) STORED',
      '    storage parameters [autovacuum_enabled = false, fillfactor = 80]',
      '',
    ].join('\n'),
  );
});

test('a generated field change prints both descriptor sides as compact prose', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'events' },
      changes: [
        {
          kind: 'column-changed',
          name: 'derived',
          fields: [
            {
              field: 'generated',
              before: undefined,
              after: { expression: 'abs(id)', stored: true },
            },
          ],
        },
      ],
    },
  ];
  assert.equal(
    formatChanges(changes),
    [
      '~ table public.events',
      '    ~ column derived: generated (none) → AS (abs(id)) STORED',
      '',
    ].join('\n'),
  );
});

test('a storage-parameter change prints sorted maps on both sides', () => {
  const changes: readonly Change[] = [
    {
      kind: 'table-changed',
      table: { schema: 'public', name: 'events' },
      changes: [
        {
          kind: 'storage-parameters-changed',
          before: { fillfactor: '70', parallel_workers: '2' },
          after: { fillfactor: '80' },
        },
      ],
    },
  ];
  assert.equal(
    formatChanges(changes),
    [
      '~ table public.events',
      '    storage parameters [fillfactor = 70, parallel_workers = 2] → [fillfactor = 80]',
      '',
    ].join('\n'),
  );
});

test('an alter-storage-parameters step prints its sorted set and reset keys', () => {
  const steps: readonly Step[] = [
    {
      kind: 'alter-storage-parameters',
      table: { schema: 'public', name: 'events' },
      set: { fillfactor: '80', autovacuum_enabled: 'false' },
      reset: ['parallel_workers'],
    },
  ];
  const plan = {
    steps,
    groups: [{ start: 0, end: 1, transactional: true }],
    hazards: [],
  } as Plan;
  assert.equal(
    formatPlan(plan),
    [
      '1 step in one transaction:',
      ' 1. alter-storage-parameters  public.events: storage parameters set [autovacuum_enabled = false, fillfactor = 80] reset [parallel_workers]',
      '',
    ].join('\n'),
  );
});

test('a generated-column-rewrite hazard names the column and the stored-row loss', () => {
  assert.equal(
    formatHazards([
      {
        kind: 'generated-column-rewrite',
        step: 0,
        entity: {
          kind: 'generated-column',
          table: { schema: 'public', name: 'events' },
          column: 'derived',
        },
      },
    ]),
    [
      'Hazards:',
      '  step 1 generated-column-rewrite public.events.derived: generated column public.events.derived is dropped and re-added — the rewrite loses its stored rows.',
      '',
    ].join('\n'),
  );
});

test('an increment-zero hazard states the rejection at apply', () => {
  assert.equal(
    formatHazards([
      {
        kind: 'increment-zero',
        step: 0,
        entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
        increment: '0',
      },
    ]),
    [
      'Hazards:',
      '  step 1 increment-zero public.s: INCREMENT 0 — PostgreSQL rejects this at apply (INCREMENT must not be zero).',
      '',
    ].join('\n'),
  );
});

test('a cache-nonpositive hazard states the rejection at apply with the actual cache', () => {
  const cache = (value: string): Hazard => ({
    kind: 'cache-nonpositive',
    step: 0,
    entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
    cache: value,
  });

  assert.equal(
    formatHazards([cache('0')]),
    [
      'Hazards:',
      '  step 1 cache-nonpositive public.s: CACHE 0 — PostgreSQL rejects this at apply (CACHE (0) must be greater than zero).',
      '',
    ].join('\n'),
  );
  assert.equal(
    formatHazards([cache('-5')]),
    [
      'Hazards:',
      '  step 1 cache-nonpositive public.s: CACHE -5 — PostgreSQL rejects this at apply (CACHE (-5) must be greater than zero).',
      '',
    ].join('\n'),
  );
});

test('a bounds-inverted hazard states the rejection at apply with both bounds', () => {
  assert.equal(
    formatHazards([
      {
        kind: 'bounds-inverted',
        step: 0,
        entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
        minValue: '100',
        maxValue: '100',
      },
    ]),
    [
      'Hazards:',
      '  step 1 bounds-inverted public.s: MINVALUE 100 must be less than MAXVALUE 100 — PostgreSQL rejects this at apply.',
      '',
    ].join('\n'),
  );
  assert.equal(
    formatHazards([
      {
        kind: 'bounds-inverted',
        step: 0,
        entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
        minValue: '500',
        maxValue: '100',
      },
    ]),
    [
      'Hazards:',
      '  step 1 bounds-inverted public.s: MINVALUE 500 must be less than MAXVALUE 100 — PostgreSQL rejects this at apply.',
      '',
    ].join('\n'),
  );
});

test('a start-out-of-bounds hazard names the edge the start crosses', () => {
  const outOfBounds = (start: string, minValue: string, maxValue: string): Hazard => ({
    kind: 'start-out-of-bounds',
    step: 0,
    entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
    start,
    minValue,
    maxValue,
  });

  assert.equal(
    formatHazards([outOfBounds('100', '1', '50')]),
    [
      'Hazards:',
      '  step 1 start-out-of-bounds public.s: START 100 is greater than MAXVALUE 50 — PostgreSQL rejects this at apply.',
      '',
    ].join('\n'),
  );
  assert.equal(
    formatHazards([outOfBounds('-100', '0', '100')]),
    [
      'Hazards:',
      '  step 1 start-out-of-bounds public.s: START -100 is less than MINVALUE 0 — PostgreSQL rejects this at apply.',
      '',
    ].join('\n'),
  );
});

test('a bound-out-of-type-range hazard names the bound, value, and data type', () => {
  const outOfRange = (
    field: 'min' | 'max',
    value: string,
    dataType: 'smallint' | 'integer' | 'bigint',
  ): Hazard => ({
    kind: 'bound-out-of-type-range',
    step: 0,
    entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
    dataType,
    field,
    value,
  });

  assert.equal(
    formatHazards([outOfRange('max', '9999999999', 'integer')]),
    [
      'Hazards:',
      '  step 1 bound-out-of-type-range public.s: MAXVALUE 9999999999 is out of range for sequence data type integer — PostgreSQL rejects this at apply.',
      '',
    ].join('\n'),
  );
  assert.equal(
    formatHazards([outOfRange('min', '-32769', 'smallint')]),
    [
      'Hazards:',
      '  step 1 bound-out-of-type-range public.s: MINVALUE -32769 is out of range for sequence data type smallint — PostgreSQL rejects this at apply.',
      '',
    ].join('\n'),
  );
});

test('a bound-tightened hazard names the field, both values, and the unmodeled state', () => {
  const tightened = (field: 'min' | 'max', before: string, after: string): Hazard => ({
    kind: 'bound-tightened',
    step: 0,
    entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
    field,
    before,
    after,
  });

  assert.equal(
    formatHazards([tightened('max', '2147483647', '99')]),
    [
      'Hazards:',
      "  step 1 bound-tightened public.s: max value 2147483647 → 99 — may fail at apply; PostgreSQL cross-checks the sequence's current value against the tightened bound, and sequence state is not modeled.",
      '',
    ].join('\n'),
  );
  assert.equal(
    formatHazards([tightened('min', '1', '10')]),
    [
      'Hazards:',
      "  step 1 bound-tightened public.s: min value 1 → 10 — may fail at apply; PostgreSQL cross-checks the sequence's current value against the tightened bound, and sequence state is not modeled.",
      '',
    ].join('\n'),
  );
});

test('multiple hazards render in payload order, numbered by their step', () => {
  const hazards: readonly Hazard[] = [
    {
      kind: 'cache-nonpositive',
      step: 4,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 'a' } },
      cache: '0',
    },
    {
      kind: 'increment-zero',
      step: 0,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 'b' } },
      increment: '0',
    },
    {
      kind: 'bound-tightened',
      step: 11,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      field: 'max',
      before: '2147483647',
      after: '99',
    },
  ];

  assert.equal(
    formatHazards(hazards),
    [
      'Hazards:',
      '  step 5 cache-nonpositive public.a: CACHE 0 — PostgreSQL rejects this at apply (CACHE (0) must be greater than zero).',
      '  step 1 increment-zero public.b: INCREMENT 0 — PostgreSQL rejects this at apply (INCREMENT must not be zero).',
      "  step 12 bound-tightened public.t.id: max value 2147483647 → 99 — may fail at apply; PostgreSQL cross-checks the sequence's current value against the tightened bound, and sequence state is not modeled.",
      '',
    ].join('\n'),
  );
});

test('no hazards render as the header alone', () => {
  assert.equal(formatHazards([]), 'Hazards:\n');
});

test('mixed sequence and identity column hazards print two- and three-part labels', () => {
  const hazards: readonly Hazard[] = [
    {
      kind: 'cache-nonpositive',
      step: 0,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      cache: '0',
    },
    {
      kind: 'bound-tightened',
      step: 3,
      entity: { kind: 'identity-column', table: { schema: 'app', name: 'users' }, column: 'id' },
      field: 'max',
      before: '100',
      after: '50',
    },
  ];

  assert.equal(
    formatHazards(hazards),
    [
      'Hazards:',
      '  step 1 cache-nonpositive public.s: CACHE 0 — PostgreSQL rejects this at apply (CACHE (0) must be greater than zero).',
      "  step 4 bound-tightened app.users.id: max value 100 → 50 — may fail at apply; PostgreSQL cross-checks the sequence's current value against the tightened bound, and sequence state is not modeled.",
      '',
    ].join('\n'),
  );
});

test('a table-rewrite hazard labels the table and states the certain cost in both directions', () => {
  const hazards: readonly Hazard[] = [
    {
      kind: 'table-rewrite',
      step: 0,
      entity: { kind: 'table', table: { schema: 'public', name: 'flipped' } },
      persistence: 'unlogged',
    },
    {
      kind: 'table-rewrite',
      step: 1,
      entity: { kind: 'table', table: { schema: 'public', name: 'backed' } },
    },
  ];

  assert.equal(
    formatHazards(hazards),
    [
      'Hazards:',
      '  step 1 table-rewrite public.flipped: SET UNLOGGED rewrites the table under an ACCESS EXCLUSIVE lock.',
      '  step 2 table-rewrite public.backed: SET LOGGED rewrites the table under an ACCESS EXCLUSIVE lock.',
      '',
    ].join('\n'),
  );
});

test('a render-refusal hazard names both colliding claims and the guard scope', () => {
  const hazards: readonly Hazard[] = [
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
    {
      kind: 'render-refusal',
      step: 0,
      entity: {
        kind: 'name-collision',
        scope: 'constraint',
        schema: 'public',
        table: 't',
        names: ['t_a_key', 't_a_key'],
      },
    },
  ];

  assert.equal(
    formatHazards(hazards),
    [
      'Hazards:',
      '  step 2 render-refusal public: index names "shared_idx" and "shared_idx" would share a schema-wide name — PostgreSQL rejects this at apply; rendering refuses this plan.',
      '  step 1 render-refusal public.t: constraint names "t_a_key" and "t_a_key" would share a table-scoped name — PostgreSQL rejects this at apply; rendering refuses this plan.',
      '',
    ].join('\n'),
  );
});

test('view additions and removals print as a view line', () => {
  const changes: readonly Change[] = [
    {
      kind: 'view-added',
      view: { schema: 'public', name: 'active', materialized: false, definition: 'SELECT 1' },
    },
    {
      kind: 'view-removed',
      view: { schema: 'app', name: 'totals', materialized: true, definition: 'SELECT 2' },
    },
  ];

  assert.equal(
    formatChanges(changes),
    ['+ view public.active', '', '- view app.totals', ''].join('\n'),
  );
});

test('a changed view appends its differing fields in the diff order', () => {
  const changes: readonly Change[] = [
    {
      kind: 'view-changed',
      view: { schema: 'public', name: 'active' },
      changes: [
        { field: 'materialized', before: false, after: true },
        { field: 'definition', before: 'SELECT 1', after: 'SELECT 2' },
        { field: 'checkOption', after: 'local' },
      ],
      before: { schema: 'public', name: 'active', materialized: false, definition: 'SELECT 1' },
      after: {
        schema: 'public',
        name: 'active',
        materialized: true,
        definition: 'SELECT 2',
      },
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ view public.active',
      '    materialized false → true',
      '    definition SELECT 1 → SELECT 2',
      '    checkOption (none) → local',
      '',
    ].join('\n'),
  );
});

test('a view output-column change names the incompatible column and falls back without one', () => {
  const changes: readonly Change[] = [
    {
      kind: 'view-changed',
      view: { schema: 'public', name: 'v' },
      changes: [
        {
          field: 'columns',
          before: [
            { name: 'a', type: 'integer' },
            { name: 'b', type: 'text' },
          ],
          after: [
            { name: 'x', type: 'integer' },
            { name: 'b', type: 'text' },
          ],
          column: 'a',
          reason: 'renamed to x',
        },
        {
          field: 'columns',
          before: [{ name: 'p', type: '' }],
          after: [{ name: 'q', type: '' }],
        },
      ],
      before: { schema: 'public', name: 'v', materialized: false, definition: 'SELECT 1' },
      after: { schema: 'public', name: 'v', materialized: false, definition: 'SELECT 1' },
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ view public.v',
      '    columns a integer, b text → x integer, b text (incompatible: a renamed to x)',
      '    columns p → q',
      '',
    ].join('\n'),
  );
});

test('a check option removal prints the absent target as (none)', () => {
  const changes: readonly Change[] = [
    {
      kind: 'view-changed',
      view: { schema: 'public', name: 'v' },
      changes: [{ field: 'checkOption', before: 'cascaded' }],
      before: {
        schema: 'public',
        name: 'v',
        materialized: false,
        definition: 'SELECT 1',
        checkOption: 'cascaded',
      },
      after: { schema: 'public', name: 'v', materialized: false, definition: 'SELECT 1' },
    },
  ];

  assert.equal(
    formatChanges(changes),
    ['~ view public.v', '    checkOption cascaded → (none)', ''].join('\n'),
  );
});

test('view plan steps print their identity', () => {
  const plan: Plan = {
    steps: [
      {
        kind: 'create-view',
        view: { schema: 'public', name: 'v', materialized: false, definition: 'SELECT 1' },
      },
      {
        kind: 'replace-view',
        view: { schema: 'public', name: 'v', materialized: false, definition: 'SELECT 2' },
      },
      { kind: 'drop-view', view: { schema: 'public', name: 'w' }, materialized: false },
    ],
    groups: [{ start: 0, end: 3, transactional: true }],
  };

  assert.equal(
    formatPlan(plan),
    [
      '3 steps in one transaction:',
      ' 1. create-view   public.v',
      ' 2. replace-view  public.v',
      ' 3. drop-view     public.w',
      '',
    ].join('\n'),
  );
});

test('extension changes print additions, removals, and schema moves', () => {
  const changes: readonly Change[] = [
    {
      kind: 'extension-added',
      extension: { name: 'btree_gist', schema: 'public', comment: 'GiST index support' },
    },
    {
      kind: 'extension-removed',
      extension: { name: 'citext', schema: 'public', comment: 'case-insensitive text' },
    },
    {
      kind: 'extension-changed',
      extension: { name: 'hstore' },
      changes: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '+ extension btree_gist',
      '',
      '- extension citext',
      '',
      '~ extension hstore: schema hs1 → hs2',
      '',
    ].join('\n'),
  );
});

test('extension plan steps print the bare name and the moved schema', () => {
  const plan: Plan = {
    steps: [
      { kind: 'create-extension', extension: { name: 'btree_gist', schema: 'public' } },
      {
        kind: 'alter-extension',
        extension: { name: 'hstore' },
        fields: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
      },
      { kind: 'drop-extension', extension: { name: 'citext' } },
    ],
    groups: [{ start: 0, end: 3, transactional: true }],
  };

  assert.equal(
    formatPlan(plan),
    [
      '3 steps in one transaction:',
      ' 1. create-extension  btree_gist',
      ' 2. alter-extension   hstore: schema hs1 → hs2',
      ' 3. drop-extension    citext',
      '',
    ].join('\n'),
  );
});

const users = { schema: 'public', name: 'users' } as const;

/** Every comment target shape, with the exact spelling the CLI prints for it. */
const COMMENT_TARGETS: readonly (readonly [string, CommentTarget])[] = [
  ['table public.users', { kind: 'table', table: users }],
  ['column public.users.email', { kind: 'column', table: users, column: 'email' }],
  [
    'sequence public.users_id_seq',
    {
      kind: 'identity-sequence',
      table: users,
      column: 'id',
      sequenceName: { schema: 'public', name: 'users_id_seq' },
    },
  ],
  ['identity column public.users.id', { kind: 'identity-sequence', table: users, column: 'id' }],
  [
    'not-null constraint public.users.email',
    {
      kind: 'not-null',
      table: users,
      column: { name: 'email', type: 'text', notNull: true },
    },
  ],
  [
    'sequence public.invoice_seq',
    { kind: 'sequence', sequence: { schema: 'public', name: 'invoice_seq' } },
  ],
  [
    'view public.active_accounts',
    { kind: 'view', view: { schema: 'public', name: 'active_accounts' }, materialized: false },
  ],
  [
    'materialized view public.account_totals',
    { kind: 'view', view: { schema: 'public', name: 'account_totals' }, materialized: true },
  ],
  [
    'column public.active_accounts.email',
    {
      kind: 'view-column',
      view: { schema: 'public', name: 'active_accounts' },
      column: 'email',
    },
  ],
  ['extension uuid-ossp', { kind: 'extension', extension: { name: 'uuid-ossp' } }],
  [
    'index public.users (email)',
    { kind: 'index', table: users, index: { unique: false, columns: ['email'] } },
  ],
  [
    'index public.users (email) — users_email_idx',
    {
      kind: 'index',
      table: users,
      index: { name: 'users_email_idx', unique: false, columns: ['email'] },
    },
  ],
  [
    'unique index public.users (email) — users_email_idx',
    {
      kind: 'index',
      table: users,
      index: { name: 'users_email_idx', unique: true, columns: ['email'] },
    },
  ],
  [
    'unique index public.users (email)',
    { kind: 'index', table: users, index: { unique: true, columns: ['email'] } },
  ],
  [
    'primary key public.users (id)',
    { kind: 'primary-key', table: users, primaryKey: { columns: ['id'] } },
  ],
  [
    'unique constraint public.users (email)',
    {
      kind: 'unique-constraint',
      table: users,
      uniqueConstraint: { columns: ['email'] },
    },
  ],
  [
    "check constraint public.users (email <> '')",
    {
      kind: 'check-constraint',
      table: users,
      checkConstraint: { expression: "email <> ''" },
    },
  ],
  [
    'exclusion constraint public.users (email WITH =)',
    {
      kind: 'exclusion-constraint',
      table: users,
      exclusionConstraint: { elements: 'email WITH =' },
    },
  ],
  [
    'foreign key public.users (team_id) → public.teams',
    {
      kind: 'foreign-key',
      table: users,
      foreignKey: {
        columns: ['team_id'],
        referencedTable: { schema: 'public', name: 'teams' },
        referencedColumns: ['id'],
      },
    },
  ],
  [
    'function public.f(integer)',
    {
      kind: 'routine',
      routine: { schema: 'public', name: 'f', args: ['integer'], kind: 'function' },
    },
  ],
  [
    'procedure public.p()',
    { kind: 'routine', routine: { schema: 'public', name: 'p', args: [], kind: 'procedure' } },
  ],
  ['trigger public.users.tg', { kind: 'trigger', trigger: { table: users, name: 'tg' } }],
  ['rule public.users.r', { kind: 'rule', rule: { table: users, name: 'r' } }],
];

/** One `comment-changed` change, omitting the absent sides so `(none)` can print. */
function commentChanged(commentTarget: CommentTarget, before?: string, after?: string): Change {
  return {
    kind: 'comment-changed',
    target: commentTarget,
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
  };
}

test('comment changes print every target shape with the signed texts', () => {
  for (const [spelling, target] of COMMENT_TARGETS) {
    assert.equal(
      formatChanges([commentChanged(target, undefined, 'new')]),
      `+ comment on ${spelling}: (none) → "new"\n`,
      `addition on ${spelling}`,
    );
    assert.equal(
      formatChanges([commentChanged(target, 'old', 'new')]),
      `~ comment on ${spelling}: "old" → "new"\n`,
      `change on ${spelling}`,
    );
    assert.equal(
      formatChanges([commentChanged(target, 'old', undefined)]),
      `- comment on ${spelling}: "old" → (none)\n`,
      `removal on ${spelling}`,
    );
  }
});

test('comment text is JSON-quoted so quotes, backslashes, newlines, and unicode stay visible', () => {
  const text = 'quote " slash \\ line\nbreak — naïve 日本語';
  assert.equal(
    formatChanges([commentChanged({ kind: 'table', table: users }, 'old', text)]),
    [
      '~ comment on table public.users: "old" → "quote \\" slash \\\\ line\\nbreak — naïve 日本語"',
      '',
    ].join('\n'),
  );
});

test('comment plan steps print every target shape and the text or (none)', () => {
  for (const [spelling, target] of COMMENT_TARGETS) {
    const plan: Plan = {
      steps: [
        { kind: 'comment', target, text: 'new' },
        { kind: 'comment', target },
      ],
      groups: [{ start: 0, end: 2, transactional: true }],
    };

    assert.equal(
      formatPlan(plan),
      [
        '2 steps in one transaction:',
        ` 1. comment  ${spelling}: "new"`,
        ` 2. comment  ${spelling}: (none)`,
        '',
      ].join('\n'),
      `comment steps on ${spelling}`,
    );
  }
});

test('same-column index comment targets stay distinct by name and uniqueness', () => {
  const indexTarget = (index: {
    readonly name?: string;
    readonly unique: boolean;
  }): CommentTarget => ({
    kind: 'index',
    table: users,
    index: { ...index, columns: ['email'] },
  });

  assert.equal(
    formatChanges([
      commentChanged(indexTarget({ name: 'users_email_idx', unique: false }), 'old', 'new'),
    ]),
    '~ comment on index public.users (email) — users_email_idx: "old" → "new"\n',
  );
  assert.equal(
    formatChanges([
      commentChanged(indexTarget({ name: 'users_email_alt_idx', unique: false }), 'old', 'new'),
    ]),
    '~ comment on index public.users (email) — users_email_alt_idx: "old" → "new"\n',
  );
  assert.equal(
    formatChanges([commentChanged(indexTarget({ unique: true }), 'old', 'new')]),
    '~ comment on unique index public.users (email): "old" → "new"\n',
  );
  assert.equal(
    formatChanges([commentChanged(indexTarget({ unique: false }), 'old', 'new')]),
    '~ comment on index public.users (email): "old" → "new"\n',
  );
});

test('a comment step prints its text JSON-quoted, not as raw whitespace', () => {
  const plan: Plan = {
    steps: [
      {
        kind: 'comment',
        target: { kind: 'sequence', sequence: { schema: 'public', name: 'invoice_seq' } },
        text: 'invoice numbers\n(legacy)',
      },
    ],
    groups: [{ start: 0, end: 1, transactional: true }],
  };

  assert.equal(
    formatPlan(plan),
    [
      '1 step in one transaction:',
      ' 1. comment  sequence public.invoice_seq: "invoice numbers\\n(legacy)"',
      '',
    ].join('\n'),
  );
});

test('schema plan steps print the bare schema name', () => {
  const plan: Plan = {
    steps: [
      { kind: 'create-schema', schema: 'app' },
      { kind: 'create-extension', extension: { name: 'btree_gist', schema: 'public' } },
    ],
    groups: [{ start: 0, end: 2, transactional: true }],
  };

  assert.equal(
    formatPlan(plan),
    [
      '2 steps in one transaction:',
      ' 1. create-schema     app',
      ' 2. create-extension  btree_gist',
      '',
    ].join('\n'),
  );
});

/**
 * The empty-string policy: `''` prints as `""`, while `(none)` or a missing token stands only
 * for `undefined`. Optional sites are probed over absent / `''` / ordinary; required-string sites
 * (column type, identity components) over ordinary / `''`, since they have no absent state.
 * The reader rejects empty names, so name/identity coverage is defensive; type/default are the
 * reader-reachable sites (#228). Ordinary and absent renderings are pinned so they cannot drift.
 */
const aTable = (overrides: Partial<Table> = {}): Table => ({
  schema: 'public',
  name: 't',
  columns: [],
  foreignKeys: [],
  uniqueConstraints: [],
  checkConstraints: [],
  indexes: [],
  policies: [],
  ...overrides,
});

const aPlan = (step: Step): Plan => ({
  steps: [step],
  groups: [{ start: 0, end: 1, transactional: true }],
});

const anIndex = (name: string | undefined): Index => ({
  unique: false,
  columns: ['email'],
  ...(name === undefined ? {} : { name }),
});

test('an empty column type prints as "" in a diff and a plan; an ordinary type is unchanged', () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ['ordinary', 'integer', 'id integer'],
    ['empty', '', 'id ""'],
  ];
  for (const [label, type, rendered] of cases) {
    const column: Column = { name: 'id', type, notNull: false };
    assert.equal(
      formatChanges([{ kind: 'table-added', table: aTable({ columns: [column] }) }]),
      ['+ table public.t', `    ${rendered}`, ''].join('\n'),
      `column type / ${label} (diff)`,
    );
    assert.equal(
      formatPlan(aPlan({ kind: 'add-column', table: { schema: 'public', name: 't' }, column })),
      ['1 step in one transaction:', ` 1. add-column  public.t.${rendered}`, ''].join('\n'),
      `column type / ${label} (plan)`,
    );
  }
});

test('an empty column default prints as DEFAULT ""; an absent default omits the clause', () => {
  const cases: readonly (readonly [string, string | undefined, string])[] = [
    ['absent', undefined, 'id integer'],
    ['empty', '', 'id integer DEFAULT ""'],
    ['ordinary', '0', 'id integer DEFAULT 0'],
  ];
  for (const [label, defaultText, rendered] of cases) {
    const column: Column = {
      name: 'id',
      type: 'integer',
      notNull: false,
      ...(defaultText === undefined ? {} : { default: defaultText }),
    };
    assert.equal(
      formatChanges([{ kind: 'table-added', table: aTable({ columns: [column] }) }]),
      ['+ table public.t', `    ${rendered}`, ''].join('\n'),
      `column default / ${label} (diff)`,
    );
    assert.equal(
      formatPlan(aPlan({ kind: 'add-column', table: { schema: 'public', name: 't' }, column })),
      ['1 step in one transaction:', ` 1. add-column  public.t.${rendered}`, ''].join('\n'),
      `column default / ${label} (plan)`,
    );
  }
});

test('an empty changed column type prints as "" on each side', () => {
  const cases: readonly (readonly [string, string, string, string])[] = [
    ['ordinary', 'integer', 'bigint', 'type integer → bigint'],
    ['empty before', '', 'bigint', 'type "" → bigint'],
    ['empty after', 'integer', '', 'type integer → ""'],
    ['both empty', '', '', 'type "" → ""'],
  ];
  for (const [label, before, after, rendered] of cases) {
    assert.equal(
      formatChanges([
        {
          kind: 'table-changed',
          table: { schema: 'public', name: 't' },
          changes: [
            { kind: 'column-changed', name: 'id', fields: [{ field: 'type', before, after }] },
          ],
        },
      ]),
      ['~ table public.t', `    ~ column id: ${rendered}`, ''].join('\n'),
      `column field type / ${label} (diff)`,
    );
  }
});

test('an empty changed default prints as ""; an absent side prints (none)', () => {
  const cases: readonly (readonly [string, string | undefined, string | undefined, string])[] = [
    ['absent both', undefined, undefined, 'default (none) → (none)'],
    ['empty before', '', undefined, 'default "" → (none)'],
    ['empty after', undefined, '', 'default (none) → ""'],
    ['empty vs ordinary', '', '0', 'default "" → 0'],
    ['ordinary', '0', '1', 'default 0 → 1'],
  ];
  for (const [label, before, after, rendered] of cases) {
    assert.equal(
      formatChanges([
        {
          kind: 'table-changed',
          table: { schema: 'public', name: 't' },
          changes: [
            {
              kind: 'column-changed',
              name: 'id',
              fields: [{ field: 'default', before, after }],
            },
          ],
        },
      ]),
      ['~ table public.t', `    ~ column id: ${rendered}`, ''].join('\n'),
      `column field default / ${label} (diff)`,
    );
  }
  assert.equal(
    formatPlan(
      aPlan({
        kind: 'alter-column',
        table: { schema: 'public', name: 't' },
        name: 'id',
        fields: [{ field: 'default', before: undefined, after: '' }],
      }),
    ),
    ['1 step in one transaction:', ' 1. alter-column  public.t.id: default (none) → ""', ''].join(
      '\n',
    ),
    'column field default / empty after (plan)',
  );
});

test('an empty index name prints as ""; an absent name has no token', () => {
  const cases: readonly (readonly [string, string | undefined, string])[] = [
    ['absent', undefined, 'index (email)'],
    ['empty', '', 'index "" (email)'],
    ['ordinary', 'idx_t_email', 'index idx_t_email (email)'],
  ];
  for (const [label, name, rendered] of cases) {
    assert.equal(
      formatChanges([
        {
          kind: 'table-changed',
          table: { schema: 'public', name: 't' },
          changes: [{ kind: 'index-added', index: anIndex(name) }],
        },
      ]),
      ['~ table public.t', `    + ${rendered}`, ''].join('\n'),
      `index name / ${label} (diff)`,
    );
    assert.equal(
      formatPlan(
        aPlan({
          kind: 'create-index',
          owner: { kind: 'table', table: { schema: 'public', name: 't' } },
          index: anIndex(name),
        }),
      ),
      ['1 step in one transaction:', ` 1. create-index  public.t: ${rendered}`, ''].join('\n'),
      `index name / ${label} (plan)`,
    );
  }
  assert.equal(
    formatChanges([
      {
        kind: 'table-changed',
        table: { schema: 'public', name: 't' },
        changes: [{ kind: 'index-added', index: { ...anIndex(''), unique: true } }],
      },
    ]),
    ['~ table public.t', '    + unique index "" (email)', ''].join('\n'),
    'unique index name / empty',
  );
});

test('an empty constraint name prints as ""; an absent name has no token', () => {
  const primaryKeyCases: readonly (readonly [string, string | undefined, string])[] = [
    ['absent', undefined, 'primary key (id)'],
    ['empty', '', 'primary key "" (id)'],
    ['ordinary', 't_pkey', 'primary key t_pkey (id)'],
  ];
  for (const [label, name, rendered] of primaryKeyCases) {
    const primaryKey: PrimaryKey = { columns: ['id'], ...(name === undefined ? {} : { name }) };
    assert.equal(
      formatChanges([{ kind: 'table-added', table: aTable({ primaryKey }) }]),
      ['+ table public.t', `    ${rendered}`, ''].join('\n'),
      `primary key name / ${label}`,
    );
  }

  const foreignKeyCases: readonly (readonly [string, string | undefined, string])[] = [
    ['absent', undefined, 'foreign key (parent_id) → public.parent (id)'],
    ['empty', '', 'foreign key "" (parent_id) → public.parent (id)'],
    ['ordinary', 'fk_t', 'foreign key fk_t (parent_id) → public.parent (id)'],
  ];
  for (const [label, name, rendered] of foreignKeyCases) {
    const foreignKey: ForeignKey = {
      columns: ['parent_id'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
      ...(name === undefined ? {} : { name }),
    };
    assert.equal(
      formatChanges([{ kind: 'table-added', table: aTable({ foreignKeys: [foreignKey] }) }]),
      ['+ table public.t', `    ${rendered}`, ''].join('\n'),
      `foreign key name / ${label}`,
    );
  }

  const uniqueCases: readonly (readonly [string, string | undefined, string])[] = [
    ['absent', undefined, 'unique constraint (email)'],
    ['empty', '', 'unique constraint "" (email)'],
    ['ordinary', 't_email_key', 'unique constraint t_email_key (email)'],
  ];
  for (const [label, name, rendered] of uniqueCases) {
    const uniqueConstraint: UniqueConstraint = {
      columns: ['email'],
      ...(name === undefined ? {} : { name }),
    };
    assert.equal(
      formatChanges([
        { kind: 'table-added', table: aTable({ uniqueConstraints: [uniqueConstraint] }) },
      ]),
      ['+ table public.t', `    ${rendered}`, ''].join('\n'),
      `unique constraint name / ${label}`,
    );
  }

  const checkCases: readonly (readonly [string, string | undefined, string])[] = [
    ['absent', undefined, 'check constraint CHECK (x > 0)'],
    ['empty', '', 'check constraint "" CHECK (x > 0)'],
    ['ordinary', 't_x_check', 'check constraint t_x_check CHECK (x > 0)'],
  ];
  for (const [label, name, rendered] of checkCases) {
    const checkConstraint: CheckConstraint = {
      expression: 'x > 0',
      ...(name === undefined ? {} : { name }),
    };
    assert.equal(
      formatChanges([
        { kind: 'table-added', table: aTable({ checkConstraints: [checkConstraint] }) },
      ]),
      ['+ table public.t', `    ${rendered}`, ''].join('\n'),
      `check constraint name / ${label}`,
    );
  }
});

test('an empty comment-target index name prints as ""; an absent name has no suffix', () => {
  const cases: readonly (readonly [string, string | undefined, string])[] = [
    ['absent', undefined, 'index public.t (email)'],
    ['empty', '', 'index public.t (email) — ""'],
    ['ordinary', 'idx_t_email', 'index public.t (email) — idx_t_email'],
  ];
  for (const [label, name, rendered] of cases) {
    const target: CommentTarget = {
      kind: 'index',
      table: { schema: 'public', name: 't' },
      index: anIndex(name),
    };
    assert.equal(
      formatChanges([{ kind: 'comment-changed', target, after: 'hello' }]),
      `+ comment on ${rendered}: (none) → "hello"\n`,
      `comment target index name / ${label} (diff)`,
    );
    assert.equal(
      formatPlan(aPlan({ kind: 'comment', target, text: 'hello' })),
      ['1 step in one transaction:', ` 1. comment  ${rendered}: "hello"`, ''].join('\n'),
      `comment target index name / ${label} (plan)`,
    );
  }
});

test('empty identity components print as "" instead of a bare separator', () => {
  const cases: readonly (readonly [string, string, string, string])[] = [
    ['ordinary', 'public', 'users', 'public.users'],
    ['empty schema', '', 'users', '"".users'],
    ['empty name', 'public', '', 'public.""'],
    ['both empty', '', '', '"".""'],
  ];
  for (const [label, schema, name, rendered] of cases) {
    assert.equal(
      formatChanges([{ kind: 'table-added', table: aTable({ schema, name }) }]),
      `+ table ${rendered}\n`,
      `identity / ${label}`,
    );
  }
});

test('index lines carry expression elements, INCLUDE, and the partial WHERE', () => {
  const entry: Index = {
    name: 't_idx',
    unique: false,
    columns: ['a', { expression: 'lower(b)' }],
    include: ['c'],
    where: 'a > 0',
  };
  const table = { schema: 'public', name: 't' };

  assert.equal(
    formatChanges([
      {
        kind: 'table-changed',
        table,
        changes: [{ kind: 'index-added', index: entry }],
      },
    ]),
    ['~ table public.t', '    + index t_idx (a, lower(b)) INCLUDE (c) WHERE a > 0', ''].join('\n'),
  );
  assert.equal(
    formatPlan(
      aPlan({
        kind: 'create-index',
        owner: { kind: 'table', table },
        index: entry,
      }),
    ),
    [
      '1 step in one transaction:',
      ' 1. create-index  public.t: index t_idx (a, lower(b)) INCLUDE (c) WHERE a > 0',
      '',
    ].join('\n'),
  );
  assert.equal(
    formatChanges([
      {
        kind: 'table-changed',
        table,
        changes: [
          {
            kind: 'index-changed',
            before: { ...entry, include: ['d'], where: 'b > 0' },
            after: entry,
          },
        ],
      },
    ]),
    ['~ table public.t', '    ~ index t_idx: include (d) → (c), where b > 0 → a > 0', ''].join(
      '\n',
    ),
  );
});

// ---------------------------------------------------------------------------
// RLS policies and row-level-security state (workstream 3)
// ---------------------------------------------------------------------------

const READ_POLICY: Policy = {
  name: 'read_accounts',
  command: 'select',
  permissive: true,
  roles: ['reader', 'auditor'],
  using: 'id > 0',
};
const WRITE_POLICY: Policy = {
  name: 'write_accounts',
  command: 'insert',
  permissive: false,
  roles: [],
  withCheck: 'id < 100',
};
const POLICY_line = (policy: Policy): string =>
  `policy ${policy.name}: ${policy.command}, ${policy.permissive ? 'permissive' : 'restrictive'}, ` +
  `roles [${policy.roles.length === 0 ? 'PUBLIC' : policy.roles.join(', ')}], ` +
  `using ${policy.using ?? '(none)'}, with check ${policy.withCheck ?? '(none)'}`;

test('added and removed tables list every policy and the row-level-security state', () => {
  assert.equal(
    formatChanges([
      {
        kind: 'table-added',
        table: {
          schema: 'public',
          name: 'accounts',
          columns: [{ name: 'id', type: 'integer', notNull: false }],
          foreignKeys: [],
          uniqueConstraints: [],
          checkConstraints: [],
          indexes: [],
          policies: [READ_POLICY, WRITE_POLICY],
          rowLevelSecurity: { enabled: true, forced: false },
        },
      },
      {
        kind: 'table-removed',
        table: aTable({ name: 'gone', policies: [READ_POLICY] }),
      },
    ]),
    [
      '+ table public.accounts',
      '    id integer',
      `    ${POLICY_line(READ_POLICY)}`,
      `    ${POLICY_line(WRITE_POLICY)}`,
      '    row-level security enabled true, forced false',
      '',
      '- table public.gone',
      `    ${POLICY_line(READ_POLICY)}`,
      '',
    ].join('\n'),
  );
});

test('policy and row-level-security table changes print every field on both sides', () => {
  const changes: readonly TableChange[] = [
    { kind: 'policy-added', policy: WRITE_POLICY },
    { kind: 'policy-removed', policy: READ_POLICY },
    {
      kind: 'policy-changed',
      before: READ_POLICY,
      after: { ...READ_POLICY, using: 'id > 1', withCheck: 'id < 100' },
    },
    {
      kind: 'row-level-security-changed',
      before: { enabled: true, forced: false },
      after: { enabled: false, forced: true },
    },
    { kind: 'row-level-security-changed', after: { enabled: true, forced: false } },
  ];

  assert.equal(
    formatChanges([
      { kind: 'table-changed', table: { schema: 'public', name: 'accounts' }, changes },
    ]),
    [
      '~ table public.accounts',
      `    + ${POLICY_line(WRITE_POLICY)}`,
      `    - ${POLICY_line(READ_POLICY)}`,
      `    ~ policy read_accounts: select, permissive, roles [reader, auditor], using id > 0, with check (none) → select, permissive, roles [reader, auditor], using id > 1, with check id < 100`,
      '    ~ row-level security enabled true → false, forced false → true',
      '    ~ row-level security enabled (none) → true, forced (none) → false',
      '',
    ].join('\n'),
  );
});

test('policy and row-level-security steps print their full payloads, including in-place alters', () => {
  const changed = { ...READ_POLICY, using: 'id > 1' };
  const steps: readonly Step[] = [
    { kind: 'create-policy', table: { schema: 'public', name: 'accounts' }, policy: WRITE_POLICY },
    { kind: 'drop-policy', table: { schema: 'public', name: 'accounts' }, policy: READ_POLICY },
    {
      kind: 'alter-policy',
      table: { schema: 'public', name: 'accounts' },
      before: READ_POLICY,
      after: changed,
    },
    {
      kind: 'alter-row-level-security',
      table: { schema: 'public', name: 'accounts' },
      field: 'enabled',
      value: false,
    },
  ];
  const details = [
    `public.accounts: ${POLICY_line(WRITE_POLICY)}`,
    `public.accounts: ${POLICY_line(READ_POLICY)}`,
    `public.accounts: ${POLICY_line(changed)}`,
    'public.accounts: row-level security enabled false',
  ];
  const width = Math.max(...steps.map((step) => step.kind.length));

  assert.equal(
    formatPlan({
      steps,
      groups: [{ start: 0, end: steps.length, transactional: true }],
    }),
    [
      `${steps.length} steps in one transaction:`,
      ...steps.map((step, index) => ` ${index + 1}. ${step.kind.padEnd(width)}  ${details[index]}`),
      '',
    ].join('\n'),
  );
});

/**
 * `formatTable` has no exhaustive union guard, so the fixture below names every `Table` key.
 * Adding a field to `Table` fails the `Record<keyof Table, true>` assignment until this fixture
 * decides how the human diff should display it; `comment` is intentionally not a table member
 * line because it is its own `Change` kind.
 */
const TABLE_FIELD_FIXTURE: Record<keyof Table, true> = {
  schema: true,
  name: true,
  columns: true,
  primaryKey: true,
  foreignKeys: true,
  uniqueConstraints: true,
  checkConstraints: true,
  exclusionConstraints: true,
  indexes: true,
  policies: true,
  rowLevelSecurity: true,
  persistence: true,
  storageParameters: true,
  partition: true,
  partitionOf: true,
  partitionDetach: true,
  unsupportedForms: true,
  owner: true,
  privileges: true,
  comment: true,
};

test('formatTable has an explicit fixture covering every Table field', () => {
  const table: Table = {
    schema: 'app',
    name: 'widgets',
    columns: [{ name: 'id', type: 'integer', notNull: true }],
    primaryKey: { name: 'widgets_pkey', columns: ['id'] },
    foreignKeys: [
      {
        columns: ['id'],
        referencedColumns: [],
        referencedTable: { schema: 'app', name: 'parents' },
      },
    ],
    uniqueConstraints: [{ name: 'widgets_code_key', columns: ['code'] }],
    checkConstraints: [{ name: 'widgets_id_check', expression: 'id > 0' }],
    exclusionConstraints: [{ elements: 'id WITH =', accessMethod: 'btree' }],
    indexes: [{ name: 'widgets_id_idx', unique: false, columns: ['id'] }],
    policies: [READ_POLICY],
    rowLevelSecurity: { enabled: false, forced: true },
    persistence: 'unlogged',
    storageParameters: undefined,
    partition: { strategy: 'range', key: ['id'] },
    partitionOf: {
      parent: { schema: 'app', name: 'parents' },
      bound: {
        kind: 'range',
        lower: [{ kind: 'literal', text: '0' }],
        upper: [{ kind: 'maxvalue' }],
      },
    },
    partitionDetach: { parent: { schema: 'app', name: 'parents' }, mode: 'concurrently' },
    unsupportedForms: [
      {
        form: 'like',
        detail: 'LIKE is not modeled',
        position: { offset: 0, line: 1, column: 1 },
      },
    ],
    owner: 'app_owner',
    privileges: [{ grantee: 'reader', privileges: ['SELECT'] }],
    comment: 'not a table member line',
  };
  assert.deepEqual(Object.keys(TABLE_FIELD_FIXTURE).sort(), Object.keys(table).sort());

  assert.equal(
    formatChanges([{ kind: 'table-added', table }]),
    [
      '+ table app.widgets',
      '    id integer NOT NULL',
      '    primary key widgets_pkey (id)',
      '    foreign key (id) → app.parents',
      '    unique constraint widgets_code_key (code)',
      '    check constraint widgets_id_check CHECK (id > 0)',
      '    exclusion constraint EXCLUDE USING btree (id WITH =)',
      '    index widgets_id_idx (id)',
      `    ${POLICY_line(READ_POLICY)}`,
      '    row-level security enabled false, forced true',
      '    partition range (id)',
      '    partition of app.parents FROM (0) TO (MAXVALUE)',
      '    detach from app.parents (concurrently)',
      '    refused LIKE at line 1: LIKE is not modeled',
      '    owner app_owner',
      '    grant reader: SELECT',
      '',
    ].join('\n'),
  );
});

test('partition and refused-form changes print in the diff vocabulary', () => {
  const changes: TableChange[] = [
    {
      kind: 'partition-changed',
      before: { strategy: 'range', key: ['id'] },
      after: { strategy: 'hash', key: ['id'] },
    },
    {
      kind: 'partition-membership-changed',
      before: {
        parent: { schema: 'app', name: 'parent' },
        bound: { kind: 'default' },
      },
    },
    { kind: 'partition-detach', parent: { schema: 'app', name: 'parent' }, mode: 'concurrently' },
    {
      kind: 'unsupported-form',
      form: 'like',
      detail: 'LIKE is not modeled',
      position: { offset: 0, line: 2, column: 1 },
    },
  ];
  assert.equal(
    formatChanges([{ kind: 'table-changed', table: { schema: 'app', name: 'child' }, changes }]),
    [
      '~ table app.child',
      '    partitioning range (id) → hash (id)',
      '    partition of app.parent DEFAULT → none',
      '    detach from app.parent (concurrently)',
      '    refused LIKE at line 2: LIKE is not modeled',
      '',
    ].join('\n'),
  );
});

test('partition steps and refusal markers print their identity and mode', () => {
  const marker = {
    identity: { schema: 'app', name: 'child' },
    form: 'inherits' as const,
    detail: 'INHERITS is not modeled',
    position: { offset: 3, line: 1, column: 4 },
  };
  const steps: Step[] = [
    {
      kind: 'attach-partition',
      table: { schema: 'app', name: 'child' },
      parent: { schema: 'app', name: 'parent' },
      bound: { kind: 'default' },
    },
    {
      kind: 'detach-partition',
      table: { schema: 'app', name: 'child' },
      parent: { schema: 'app', name: 'parent' },
      mode: 'finalize',
    },
    { kind: 'alter-partitioning', table: { schema: 'app', name: 'parent' } },
    { kind: 'refuse-unsupported-form', ...marker },
  ];
  const width = Math.max(...steps.map((step) => step.kind.length));
  assert.equal(
    formatPlan({ steps, groups: [{ start: 0, end: steps.length, transactional: true }] }),
    [
      `${steps.length} steps in one transaction:`,
      ` 1. ${'attach-partition'.padEnd(width)}  app.child: attach to app.parent DEFAULT`,
      ` 2. ${'detach-partition'.padEnd(width)}  app.child: detach from app.parent (finalize)`,
      ` 3. ${'alter-partitioning'.padEnd(width)}  app.parent: partitioning none`,
      ` 4. ${'refuse-unsupported-form'.padEnd(width)}  app.child: refused INHERITS at line 1: INHERITS is not modeled`,
      '',
    ].join('\n'),
  );
});

test('partition refusals print the marker detail and the standalone detach mode', () => {
  const hazards: Hazard[] = [
    {
      kind: 'render-refusal',
      step: 0,
      entity: {
        kind: 'refused-form',
        table: { schema: 'app', name: 'child' },
        form: 'alter-partition-by',
        detail: 'ALTER TABLE … PARTITION BY is not modeled',
        position: { offset: 0, line: 1, column: 1 },
      },
    },
    {
      kind: 'render-refusal',
      step: 1,
      entity: {
        kind: 'partition-detach',
        table: { schema: 'app', name: 'child' },
        mode: 'concurrently',
      },
    },
  ];
  assert.equal(
    formatHazards(hazards),
    [
      'Hazards:',
      '  step 1 render-refusal app.child: refused ALTER TABLE … PARTITION BY: ALTER TABLE … PARTITION BY is not modeled — rendering refuses this plan.',
      '  step 2 render-refusal app.child: DETACH PARTITION concurrently cannot run inside a transaction — this step stands alone.',
      '',
    ].join('\n'),
  );
});

test('refusal steps spell every target family raw, without SQL quoting', () => {
  const marker = {
    form: 'sql_body',
    detail: 'SQL-standard body is not modeled',
    position: { offset: 2, line: 3, column: 4 },
  };
  const steps: Step[] = [
    { kind: 'refuse-unsupported-form', identity: { schema: 'app', name: 'child' }, ...marker },
    {
      kind: 'refuse-unsupported-form',
      identity: { kind: 'routine', routine: { schema: 'app', name: 'calculate' } },
      ...marker,
    },
    {
      kind: 'refuse-unsupported-form',
      identity: {
        kind: 'trigger',
        trigger: { table: { schema: 'app', name: 'child' }, name: 'audit' },
      },
      ...marker,
    },
    {
      kind: 'refuse-unsupported-form',
      identity: {
        kind: 'rule',
        rule: { table: { schema: 'app', name: 'child' }, name: 'rewrite' },
      },
      ...marker,
    },
    {
      kind: 'refuse-unsupported-form',
      identity: { kind: 'routine', routine: { schema: 'app', name: 'odd name' } },
      ...marker,
    },
  ];
  const width = Math.max(...steps.map((step) => step.kind.length));
  assert.equal(
    formatPlan({ steps, groups: [{ start: 0, end: steps.length, transactional: true }] }),
    [
      `${steps.length} steps in one transaction:`,
      ` 1. ${'refuse-unsupported-form'.padEnd(width)}  app.child: refused sql_body at line 3: SQL-standard body is not modeled`,
      ` 2. ${'refuse-unsupported-form'.padEnd(width)}  app.calculate: refused sql_body at line 3: SQL-standard body is not modeled`,
      ` 3. ${'refuse-unsupported-form'.padEnd(width)}  app.child.audit: refused sql_body at line 3: SQL-standard body is not modeled`,
      ` 4. ${'refuse-unsupported-form'.padEnd(width)}  app.child.rewrite: refused sql_body at line 3: SQL-standard body is not modeled`,
      ` 5. ${'refuse-unsupported-form'.padEnd(width)}  app.odd name: refused sql_body at line 3: SQL-standard body is not modeled`,
      '',
    ].join('\n'),
  );
});

test('refused-form hazards label every target family by its own identity key', () => {
  const marker = {
    form: 'sql_body',
    detail: 'SQL-standard body is not modeled',
    position: { offset: 2, line: 3, column: 4 },
  };
  const hazards: Hazard[] = [
    {
      kind: 'render-refusal',
      step: 0,
      entity: { kind: 'refused-form', table: { schema: 'app', name: 'child' }, ...marker },
    },
    {
      kind: 'render-refusal',
      step: 1,
      entity: { kind: 'refused-form', routine: { schema: 'app', name: 'calculate' }, ...marker },
    },
    {
      kind: 'render-refusal',
      step: 2,
      entity: {
        kind: 'refused-form',
        trigger: { table: { schema: 'app', name: 'child' }, name: 'audit' },
        ...marker,
      },
    },
    {
      kind: 'render-refusal',
      step: 3,
      entity: {
        kind: 'refused-form',
        rule: { table: { schema: 'app', name: 'child' }, name: 'rewrite' },
        ...marker,
      },
    },
  ];
  assert.equal(
    formatHazards(hazards),
    [
      'Hazards:',
      '  step 1 render-refusal app.child: refused sql_body: SQL-standard body is not modeled — rendering refuses this plan.',
      '  step 2 render-refusal app.calculate: refused sql_body: SQL-standard body is not modeled — rendering refuses this plan.',
      '  step 3 render-refusal app.child.audit: refused sql_body: SQL-standard body is not modeled — rendering refuses this plan.',
      '  step 4 render-refusal app.child.rewrite: refused sql_body: SQL-standard body is not modeled — rendering refuses this plan.',
      '',
    ].join('\n'),
  );
});

/** A routine named `name` in `public`: a volatile, non-strict invoker function with no args. */
const routine = (
  name: string,
  fields: Partial<Omit<Routine, 'schema' | 'name'>> = {},
): Routine => ({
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

test('routine, trigger, and rule changes print their family lines and fields', () => {
  const routineRef = { schema: 'public', name: 'f', args: ['integer'], kind: 'function' as const };
  const changes: readonly Change[] = [
    { kind: 'routine-added', routine: routine('f', { args: ['integer'], language: 'sql' }) },
    { kind: 'routine-removed', routine: routine('gone') },
    {
      kind: 'routine-changed',
      routine: routineRef,
      changes: [
        { field: 'body', before: '$$ SELECT 1 $$', after: '$$ SELECT 2 $$' },
        { field: 'owner', before: 'old', after: 'new' },
      ],
      before: routine('f', { args: ['integer'], owner: 'old' }),
      after: routine('f', { args: ['integer'], body: '$$ SELECT 2 $$', owner: 'new' }),
    },
    {
      kind: 'trigger-changed',
      trigger: { table: users, name: 'tg' },
      changes: [{ field: 'timing', before: 'after', after: 'before' }],
      before: {
        table: users,
        name: 'tg',
        timing: 'after',
        events: ['insert'],
        function: { schema: 'public', name: 'f' },
      },
      after: {
        table: users,
        name: 'tg',
        timing: 'before',
        events: ['insert'],
        function: { schema: 'public', name: 'f' },
      },
    },
    {
      kind: 'rule-changed',
      rule: { table: users, name: 'r' },
      changes: [{ field: 'where', before: undefined, after: 'true' }],
      before: { table: users, name: 'r', event: 'select' },
      after: { table: users, name: 'r', event: 'select', where: 'true' },
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '+ function public.f(integer)',
      '    returns (none)',
      '    parameters (none)',
      '    language sql, volatility volatile, strict false, security invoker, parallel unsafe',
      '    body $$ SELECT 1 $$',
      '',
      '- function public.gone()',
      '    returns (none)',
      '    parameters (none)',
      '    language (none), volatility volatile, strict false, security invoker, parallel unsafe',
      '    body $$ SELECT 1 $$',
      '',
      '~ function public.f(integer)',
      '    body $$ SELECT 1 $$ → $$ SELECT 2 $$',
      '    owner old → new',
      '',
      '~ trigger public.users.tg',
      '    timing after → before',
      '',
      '~ rule public.users.r',
      '    where (none) → true',
      '',
    ].join('\n'),
  );
});

test('routine privilege changes print their grant or revoke action', () => {
  const routineRef = { schema: 'public', name: 'f', args: ['integer'], kind: 'function' as const };
  const changes: readonly Change[] = [
    {
      kind: 'routine-changed',
      routine: routineRef,
      changes: [
        {
          field: 'privileges',
          before: [{ grantee: 'PUBLIC', privileges: ['EXECUTE'], action: 'grant' }],
          after: [{ grantee: 'PUBLIC', privileges: ['EXECUTE'], action: 'revoke' }],
        },
      ],
      before: routine('f', {
        args: ['integer'],
        privileges: [{ grantee: 'PUBLIC', privileges: ['EXECUTE'], action: 'grant' }],
      }),
      after: routine('f', {
        args: ['integer'],
        privileges: [{ grantee: 'PUBLIC', privileges: ['EXECUTE'], action: 'revoke' }],
      }),
    },
  ];

  assert.equal(
    formatChanges(changes),
    [
      '~ function public.f(integer)',
      '    privileges [grant PUBLIC: EXECUTE] → [revoke PUBLIC: EXECUTE]',
      '',
    ].join('\n'),
  );
});

test('programmable plan steps print their payloads and privilege objects', () => {
  const routineRef = { schema: 'public', name: 'f', args: ['integer'], kind: 'function' as const };
  const plan: Plan = {
    steps: [
      { kind: 'create-routine', routine: routine('f', { args: ['integer'] }) },
      { kind: 'drop-routine', routine: routineRef },
      {
        kind: 'create-trigger',
        trigger: {
          table: users,
          name: 'tg',
          timing: 'after',
          events: ['insert'],
          function: { schema: 'public', name: 'f' },
        },
      },
      { kind: 'drop-trigger', trigger: { table: users, name: 'tg' } },
      { kind: 'create-rule', rule: { table: users, name: 'r', event: 'select', also: true } },
      { kind: 'drop-rule', rule: { table: users, name: 'r' } },
      { kind: 'alter-owner', object: { kind: 'routine', routine: routineRef }, owner: 'app' },
      {
        kind: 'grant',
        object: { kind: 'routine', routine: routineRef },
        grant: { grantee: 'reader', privileges: ['EXECUTE'] },
      },
      {
        kind: 'revoke',
        object: { kind: 'routine', routine: routineRef },
        grant: { grantee: 'PUBLIC', privileges: ['EXECUTE'] },
      },
    ],
    groups: [{ start: 0, end: 9, transactional: true }],
  };

  const lines = formatPlan(plan).split('\n');
  assert.equal(lines[0], '9 steps in one transaction:');
  assert.equal(lines[1], ' 1. create-routine  public.f(integer)');
  assert.equal(lines[2], ' 2. drop-routine    public.f(integer)');
  assert.equal(
    lines[3],
    ' 3. create-trigger  public.users.tg: after insert on public.users execute function public.f()',
  );
  assert.equal(lines[4], ' 4. drop-trigger    public.users.tg');
  assert.equal(lines[5], ' 5. create-rule     public.users.r: on select do also nothing');
  assert.equal(lines[6], ' 6. drop-rule       public.users.r');
  assert.equal(lines[7], ' 7. alter-owner     function public.f(integer): owner app');
  assert.equal(lines[8], ' 8. grant           function public.f(integer): grant reader: EXECUTE');
  assert.equal(lines[9], ' 9. revoke          function public.f(integer): revoke PUBLIC: EXECUTE');
});
