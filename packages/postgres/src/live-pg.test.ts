import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { diff, effectiveSequence, plan } from '@schemamill/core';
import type {
  CatalogReader,
  Diagnostic,
  Extension,
  Identity,
  Model,
  Plan,
  ReadResult,
  Routine,
  Sequence,
  SequenceIdentity,
  SequenceOwner,
  Table,
  View,
} from '@schemamill/core';

import {
  catalogReader,
  importDump,
  introspectLive,
  prepareConnection,
  RenderRefusalError,
  renderSql,
} from './index.ts';
import { baselineOccupancyRefusedTarget, scenes } from './live-scenes.ts';
import type {
  ExpectedUnsupportedForm,
  IntrospectionIgnore,
  LiveScene,
  SceneCheck,
  SceneIntrospection,
} from './live-scenes.ts';

/**
 * The live-PostgreSQL harness: every scene is built, migrated, dumped, imported back, and
 * compared against a database built directly from its target model.
 *
 * Gated on `SCHEMAMILL_TEST_PG_URL`, a libpq connection URI (for example
 * `postgresql://postgres:postgres@localhost:5432/postgres`, or the socket form
 * `postgresql:///postgres?host=/tmp/pgsock&port=5432`). Unset, the suite is skipped with a
 * reason, so `pnpm test` stays green without PostgreSQL. Set but unreachable, it fails loudly
 * rather than skipping. The harness spawns `psql` and `pg_dump` from `PATH` and adds no client
 * dependency of its own; the server must be PostgreSQL 13 or newer (`DROP DATABASE … FORCE`).
 * The parent test reads `server_version_num` once before the scene loop, and a scene whose
 * `minServerMajor` exceeds the server's major is skipped with a named reason, so a scene
 * carrying PostgreSQL 18 shapes still lets older local servers run the rest of the corpus.
 * The parent test also reads the connected server's major through production `introspectLive`,
 * compares it with its own query, and threads it into the render probes as guidance-only input.
 *
 * Every render in this file targets that major: the baseline and target builds, the plan
 * checks' probe renders, and the migration all pass `{ targetVersion: serverMajor }`, so the
 * SQL is generated for the server that will apply it. Plan checks also receive the scene's
 * target model in their render options, so a probe render validates the declarations the
 * migrated target carries, not only the plan's steps. A synthesized reset form the server
 * cannot accept therefore refuses by name before any statement runs, instead of reaching
 * `psql` as SQL the server rejects.
 *
 * Per scene, sequentially: both databases are created fresh and any raw `setupSql` the scene
 * declares is applied to both, for ambient state like a non-public schema; the baseline
 * database gets the build SQL for the baseline model (the plan from an empty model), the
 * target database the build SQL for the target model plus any raw `targetExtraSql` the scene
 * declares for objects the model cannot represent; the baseline database then gets
 * `renderSql(plan(baseline, target))`, rendered for the server under test. The scene's plan
 * checks run against that plan before any SQL, its catalog checks
 * run against the baseline database after its build, its target checks against the target
 * database after its build, and its probes and remaining checks after the migration. Both
 * databases are dumped with `pg_dump --schema-only --no-owner
 * --no-privileges`, both dumps are imported, neither import may report an error diagnostic,
 * the modeled sequences, identity columns, and extensions must come back exactly (see
 * `assertSequencesRetained`, `assertIdentitiesRetained`, and `assertExtensionsRetained`), the
 * scene's import checks run against both imported models (see `assertImportChecks`), its
 * cross-import checks compare the two imports to each other (see `assertCrossImportChecks`),
 * and `diff` between the imported models must be exactly empty. A scene that declares an `introspection` assertion is then read
 * back through the production `catalogReader` (see `assertIntrospection`). Databases are
 * dropped best-effort, so a failed scene still cleans up after itself.
 */

const execFileAsync = promisify(execFile);

/** The connection URI from the environment, or `undefined` when unset or empty. */
const pgUrl = process.env.SCHEMAMILL_TEST_PG_URL || undefined;

/**
 * Eight hex characters, computed once per run, that suffix every scene database this run
 * creates. Two harness runs against one cluster then never create or drop each other's
 * databases, and a crashed run can only leave behind its own token's databases.
 */
const runToken = randomBytes(4).toString('hex');

/** The empty baseline of every build render: a build projects a model onto an empty database. */
const EMPTY_MODEL: Model = { tables: [], sequences: [], views: [], extensions: [] };

test(
  'live PostgreSQL: build, migrate, dump, import, compare',
  { skip: pgUrl === undefined ? 'SCHEMAMILL_TEST_PG_URL is not set' : false },
  async (t) => {
    if (pgUrl === undefined) return; // Unreachable: the test is skipped when the URL is unset.
    const baseUrl = validateBaseUrl(pgUrl);
    await assertReachable(baseUrl);
    const serverMajor = Math.floor(
      Number.parseInt(await query(baseUrl, 'show server_version_num'), 10) / 10000,
    );
    // Production detection rides the same one-snapshot catalog read the introspection checks use.
    // The harness keeps its own `show server_version_num` result as the authority to compare it
    // against, so a disagreement between the two sources fails the suite by name.
    const liveRead = await introspectLive(baseUrl);
    const detectedMajor = liveRead.detectedMajor;
    if (detectedMajor === undefined) {
      throw new Error(
        `the production live read carried no detected major: ${liveRead.diagnostics.map((diagnostic) => diagnostic.message).join('; ')}`,
      );
    }
    assert.equal(
      detectedMajor,
      serverMajor,
      "production detection agrees with the harness's server_version_num result",
    );
    assertDetectedMajorGuidance(serverMajor, detectedMajor);

    const workDir = await mkdtemp(join(tmpdir(), 'schemamill-live-pg-'));
    try {
      for (const scene of scenes) {
        const minMajor = scene.minServerMajor;
        await t.test(
          scene.name,
          {
            skip:
              minMajor !== undefined && minMajor > serverMajor
                ? `requires PostgreSQL ${minMajor} or newer (server is ${serverMajor})`
                : false,
          },
          async () => {
            await runScene(baseUrl, workDir, scene, serverMajor, detectedMajor);
          },
        );
      }
      await t.test(
        'transaction rollback: a failed statement leaves no partial effect',
        async () => {
          await assertRollbackLeavesNoPartialEffect(baseUrl, workDir, serverMajor);
        },
      );
      await t.test(
        'falsification: without the wrappers a failed statement leaves partial effect',
        async () => {
          await assertStrippedWrappersLeavePartialEffect(baseUrl, workDir, serverMajor);
        },
      );
      await t.test(
        'falsification: wrapping the standalone concurrent build is refused',
        async () => {
          await assertConcurrentBuildRejectsWrapping(baseUrl, workDir, serverMajor);
        },
      );
      await t.test(
        'baseline occupancy: the colliding twin fails at apply, the accepted plan applies',
        async () => {
          await assertBaselineOccupancyRefusal(baseUrl, workDir, serverMajor);
        },
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  },
);

/**
 * The guard's state-skip allowance, without a live server. A dump carries the two state-only
 * statements only when sequence state is dumped (`SELECT setval(…)`) or restated
 * (`ALTER SEQUENCE … RESTART`); the harness dumps with `--schema-only`, which emits neither, so
 * this crafted dump is the committed exercise of `isSequenceStateSkip`: the allowance admits
 * the two state skips, and one structural sequence diagnostic still fails the guard.
 */
test('the sequence retention guard allows state-only skips and rejects structural diagnostics', async () => {
  const dump = [
    'CREATE SEQUENCE public.state_seq',
    '    START WITH 1',
    '    INCREMENT BY 1',
    '    NO MINVALUE',
    '    NO MAXVALUE',
    '    CACHE 1;',
    "SELECT pg_catalog.setval('public.state_seq', 7, true);",
    'ALTER SEQUENCE public.state_seq RESTART WITH 3;',
  ].join('\n');
  const imported = await importDump(dump);
  const scene: LiveScene = {
    name: 'state-only-skips',
    baseline: { tables: [], sequences: [], views: [], extensions: [] },
    target: {
      tables: [],
      sequences: [effectiveSequence({ schema: 'public', name: 'state_seq' })],
      views: [],
      extensions: [],
    },
  };

  assert.deepEqual(
    imported.diagnostics.map((diagnostic) => diagnostic.message),
    [
      "skipped SELECT setval('public.state_seq', 7, true)",
      'skipped ALTER SEQUENCE public.state_seq (RESTART)',
    ],
    'the crafted dump imports as exactly the two state-only skips',
  );

  // The state-only skips are allowed: the guard must not fail on this dump.
  assertSequencesRetained('crafted state-only dump', scene, imported);

  const structural: Diagnostic = {
    kind: 'skip',
    code: 'unsupported-statement',
    object: 'public.state_seq',
    message: 'skipped CREATE SEQUENCE public.state_seq (unsupported data type)',
  };
  assert.throws(
    () =>
      assertSequencesRetained('crafted structural dump', scene, {
        ...imported,
        diagnostics: [...imported.diagnostics, structural],
      }),
    /the import named structural sequence problems/,
    'a structural sequence diagnostic must fail the sequence retention guard',
  );
});

/**
 * The RLS scene's plan and catalog claims are checkable without a server: the plan shape and the
 * scene's introspection assertion are facts about the scene, while the catalog facts need
 * `SCHEMAMILL_TEST_PG_URL` and are asserted only by the gated harness loop. This guard keeps the
 * non-live half of the scene honest on every `pnpm test` run.
 */
test('the row-level-security scene plans same-phase policies and asserts catalog introspection', () => {
  const scene = scenes.find((candidate) => candidate.name === 'row-level-security');
  assert.ok(scene !== undefined, 'the row-level-security scene is part of the live corpus');
  assert.deepEqual(
    scene.introspection,
    { assert: 'matches-import' },
    'catalog RLS introspection matches the applied dump import',
  );

  const planned = plan(scene.baseline, scene.target);
  assert.deepEqual(
    planned.steps.map((step) => step.kind),
    [
      'alter-row-level-security',
      'drop-policy',
      'alter-policy',
      'create-policy',
      'alter-row-level-security',
    ],
    'negative bit, drop, in-place alter, create, positive bit in one early phase',
  );
  assert.equal(planned.policyRefusal, undefined, 'the scene carries no unplaceable policy');
  assert.equal(planned.groups.length, 1, 'all policy steps share the one transaction group');
  assert.ok(planned.groups[0]?.transactional, 'policy steps are transactional');
  assert.ok(
    (scene.checks ?? []).some((check) => check.sql.includes('pg_policy')),
    'the scene pins pg_policy rows',
  );
  assert.ok(
    (scene.checks ?? []).some(
      (check) => check.sql.includes('relrowsecurity') && check.sql.includes('relforcerowsecurity'),
    ),
    'the scene pins both pg_class row-security flags',
  );
});

/**
 * The alter-policy-in-place scene's primary discriminator is a render fact, so its non-live half
 * runs on every `pnpm test` run without a live URL: the scene exists with no floor, the rewrite is
 * one in-place step, its SQL is an ALTER POLICY with every modeled clause and the declared
 * multi-role order and no drop or create for the named policy, the catalog checks name the
 * OID/role/expression facts, the scene asserts `matches-import` introspection with policy role
 * order excluded, and the two dumps carry both per-source and cross-import checks. The catalog
 * values themselves need a live URL.
 */
test('the alter-policy-in-place scene pins the in-place multi-role SQL discriminator', () => {
  const scene = scenes.find((candidate) => candidate.name === 'alter-policy-in-place');
  assert.ok(scene !== undefined, 'the alter-policy-in-place scene is part of the live corpus');
  assert.equal(scene.minServerMajor, undefined, 'the modeled subset has no server floor');
  assert.deepEqual(
    scene.introspection,
    { assert: 'matches-import' },
    'catalog policy introspection matches the applied dump import',
  );
  assert.deepEqual(
    scene.introspectionIgnore,
    ['policy.roleOrder'],
    'pg_dump emits the TO list from an unordered pg_roles subquery, so policy role order is excluded from dump parity',
  );

  const planned = plan(scene.baseline, scene.target);
  assert.deepEqual(
    planned.steps.map((step) => step.kind),
    ['alter-policy'],
    'a roles-and-USING rewrite is one in-place step with no policy window',
  );

  const sql = renderSql(planned, {
    targetVersion: 13,
    baseline: scene.baseline,
    targetModel: scene.target,
  });
  assert.match(
    sql,
    /ALTER POLICY reader_policy ON public\.accounts TO alter_policy_reader, alter_policy_auditor USING \(id > 1\) WITH CHECK \(id < 100\);/,
    'the migration rewrites every modeled clause and both roles in place',
  );
  assert.doesNotMatch(sql, /DROP\s+POLICY\s+reader_policy\b/, 'no drop of the named policy');
  assert.doesNotMatch(sql, /CREATE\s+POLICY\s+reader_policy\b/, 'no create of the named policy');

  const before = scene.baseline.tables[0]?.policies[0];
  const after = scene.target.tables[0]?.policies[0];
  assert.notDeepEqual(before?.roles, after?.roles, 'the role list changes');
  assert.notEqual(before?.using, after?.using, 'the USING expression changes');
  assert.equal(before?.withCheck, after?.withCheck, 'WITH CHECK is carried unchanged');
  assert.equal(
    scene.baseline.tables[0]?.rowLevelSecurity?.enabled,
    true,
    'RLS is enabled in the baseline',
  );
  assert.equal(
    scene.target.tables[0]?.rowLevelSecurity?.enabled,
    true,
    'RLS stays enabled in the target: no default-deny window',
  );

  const checkSql = [
    ...(scene.baselineChecks ?? []),
    ...(scene.targetChecks ?? []),
    ...(scene.checks ?? []),
  ]
    .map((check) => check.sql)
    .join('\n');
  assert.match(checkSql, /pg_policy/, 'the scene reads the pg_policy row');
  assert.match(checkSql, /oid/, 'the scene captures the policy OID');
  assert.match(checkSql, /polroles/, 'the scene pins the policy roles');
  assert.match(checkSql, /pg_get_expr\(polqual, polrelid\)/, 'the scene pins USING');
  assert.match(checkSql, /pg_get_expr\(polwithcheck, polrelid\)/, 'the scene pins WITH CHECK');
  assert.match(checkSql, /relrowsecurity/, 'the scene pins the RLS flag');

  // The target database's captured role list must be compared with the applied database's current
  // roles; a capture nobody reads would not rule out a rewrite that changed the wrong roles.
  const appliedRolesCheck = (scene.checks ?? []).find(
    (check) => check.sql.includes('polroles') && typeof check.expected === 'function',
  );
  assert.ok(
    appliedRolesCheck !== undefined,
    'the applied checks compare current roles with a captured target value',
  );
  const rolesExpectation = appliedRolesCheck.expected as (
    captured: ReadonlyMap<string, string>,
  ) => string;
  assert.equal(
    rolesExpectation(new Map([['targetRoles', '{16385,16386}']])),
    '{16385,16386}',
    'the applied roles check reads the captured target roles',
  );
  assert.equal(
    rolesExpectation(new Map()),
    '<targetRoles was not captured>',
    'a missing capture fails loudly instead of passing vacuously',
  );

  assert.ok((scene.planChecks ?? []).length > 0, 'the scene pins the plan discriminator');
  assert.ok((scene.importChecks ?? []).length > 0, 'the scene pins each dump import');
  assert.ok((scene.crossImportChecks ?? []).length > 0, 'the scene compares both imports');
});

/**
 * The `policy.roleOrder` ignore normalizes only policy role order: two models that differ solely
 * in role order deep-equal after normalization, a different role membership still differs, and
 * an empty ignore returns the model unchanged with its original order.
 */
test('withoutIgnoredFacts excludes only policy role order for policy.roleOrder', () => {
  const withRoles = (roles: readonly string[]): Model => ({
    tables: [
      {
        schema: 'public',
        name: 'accounts',
        columns: [],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [{ name: 'reader_policy', command: 'all', permissive: true, roles }],
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  });
  const declared = withRoles(['alter_policy_reader', 'alter_policy_auditor']);
  const dumped = withRoles(['alter_policy_auditor', 'alter_policy_reader']);
  assert.deepEqual(
    withoutIgnoredFacts(declared, ['policy.roleOrder']),
    withoutIgnoredFacts(dumped, ['policy.roleOrder']),
    'role order is excluded when policy.roleOrder is ignored',
  );
  assert.notDeepEqual(
    withoutIgnoredFacts(withRoles(['reader']), ['policy.roleOrder']),
    withoutIgnoredFacts(withRoles(['auditor', 'reader']), ['policy.roleOrder']),
    'role membership is still compared when policy.roleOrder is ignored',
  );
  assert.equal(
    withoutIgnoredFacts(declared, []),
    declared,
    'no ignore returns the model unchanged with its original role order',
  );
});

/**
 * The persistence-attributes scene's non-live half is checkable on every `pnpm test` run: the
 * scene exists, it pins the three catalog families the live harness reads, and it makes no
 * catalog-introspection claim because catalog parity for these attributes is deferred. The
 * catalog values themselves need `SCHEMAMILL_TEST_PG_URL` and are asserted only in the gated loop.
 */
test('the persistence-attributes scene pins catalog facts and omits catalog introspection', () => {
  const scene = scenes.find((candidate) => candidate.name === 'persistence-attributes');
  assert.ok(scene !== undefined, 'the persistence-attributes scene is part of the live corpus');
  assert.equal(
    scene.introspection,
    undefined,
    'catalog introspection of persistence attributes is deferred',
  );

  const checks = [
    ...(scene.baselineChecks ?? []),
    ...(scene.targetChecks ?? []),
    ...(scene.checks ?? []),
  ];
  const sql = checks.map((check) => check.sql).join('\n');
  assert.match(sql, /attgenerated/, 'the scene pins the generated-column catalog flag');
  assert.match(sql, /pg_get_expr/, 'the scene pins the stored generation expression');
  assert.match(sql, /reloptions/, 'the scene pins the table storage parameters');
  assert.ok(
    checks.some((check) => check.sql.includes('unnest(reloptions)') && /order by/i.test(check.sql)),
    'the reloptions comparison is order-insensitive',
  );

  const planned = plan(scene.baseline, scene.target);
  assert.deepEqual(
    planned.steps.map((step) => step.kind),
    ['add-column', 'alter-storage-parameters'],
    'a generated column is added and storage parameters are set before the phase-13 alter',
  );
});

/**
 * The refused-form diagnostics are import facts, and `pg_dump` cannot carry `LIKE` (it expands
 * the copied columns) or guarantee an `INHERITS` spelling, so a live dump cannot prove them.
 * This crafted-dump test runs on every `pnpm test` run and pins the exact brief wording beside
 * the structured marker the importer attaches to each named table.
 */
test('the refused forms import with the exact diagnostics and markers', async () => {
  const dump = [
    'CREATE TABLE app.src (id integer);',
    'CREATE TABLE app.like (LIKE app.src);',
    'CREATE TABLE app.parent (id integer);',
    'CREATE TABLE app.child (b integer) INHERITS (app.parent);',
  ].join('\n');

  const { model: imported, diagnostics } = await importDump(dump);
  const expected = [
    'LIKE clause on app.like is not represented yet; the table is marked unsupported',
    'inheritance on app.child is not represented yet; the table is marked unsupported',
  ];
  assert.deepEqual(
    diagnostics
      .filter((diagnostic) => diagnostic.kind === 'flag')
      .map((diagnostic) => diagnostic.message),
    expected,
  );
  for (const [name, detail, form] of [
    ['like', expected[0], 'like'],
    ['child', expected[1], 'inherits'],
  ] as const) {
    const entry = imported.tables.find(
      (candidate) => candidate.schema === 'app' && candidate.name === name,
    );
    assert.ok(entry, `app.${name} is imported`);
    assert.deepEqual(
      entry.unsupportedForms?.map((marker) => ({ form: marker.form, detail: marker.detail })),
      [{ form, detail }],
    );
    assert.ok(
      entry.unsupportedForms?.[0]?.position !== undefined,
      `app.${name} has a source position`,
    );
  }
});

/**
 * The partition and refusal scenes' plan facts are checkable without a server. Calling the
 * scenes' own checks here keeps the emitted partition SQL and every refusal message honest on
 * a local run, where the gated live scenes skip; the live leg still applies the SQL and proves
 * the catalog facts.
 */
test('the partition and refused-form scenes pin their plan and import facts without a server', async () => {
  for (const name of [
    'partition-round-trip',
    'like-refusal',
    'inherits-refusal',
    'plan-render-refusal',
    'comment-target-collision-refusal',
  ]) {
    const scene = scenes.find((candidate) => candidate.name === name);
    assert.ok(scene !== undefined, `${name} is part of the live corpus`);
    assert.equal(scene.minServerMajor, undefined, `${name} has no PostgreSQL 18 floor`);
    const migration = plan(scene.baseline, scene.target);
    for (const check of scene.planChecks ?? []) {
      const failure = check.failure(migration.steps, migration, 13, {
        baseline: scene.baseline,
        targetModel: scene.target,
        targetVersion: 13,
      });
      assert.ok(failure === undefined, `${name}: ${check.description}: ${String(failure)}`);
    }
  }

  const partition = scenes.find((candidate) => candidate.name === 'partition-round-trip');
  assert.deepEqual(partition?.target.tables[0]?.partition, {
    strategy: 'range',
    key: ['occurred'],
  });
  assert.deepEqual(
    partition?.target.tables.map((entry) => entry.name),
    ['events', 'events_2026', 'events_rest'],
  );

  // The raw `PARTITION OF` child appended to both live databases is grammar, not model: a typed
  // column list there is a syntax error, so an omitted list must import as the same tagged bound
  // with no inheritance refusal. The live leg still proves the statement applies on the server.
  const directChild = partition?.targetExtraSql;
  assert.ok(directChild !== undefined, 'the partition scene declares a direct PARTITION OF child');
  const { model: imported, diagnostics } = await importDump(
    [
      'CREATE TABLE public.events (id integer, region text, occurred date) PARTITION BY RANGE (occurred);',
      directChild,
    ].join('\n'),
  );
  assert.deepEqual(diagnostics, [], 'the direct child imports without findings');
  const child = imported.tables.find((candidate) => candidate.name === 'events_direct');
  assert.ok(child !== undefined, 'public.events_direct is imported');
  assert.deepEqual(child.partitionOf, {
    parent: { schema: 'public', name: 'events' },
    bound: {
      kind: 'range',
      lower: [{ kind: 'literal', text: "'2027-01-01'" }],
      upper: [{ kind: 'literal', text: "'2028-01-01'" }],
    },
  });
  assert.equal(child.unsupportedForms, undefined, 'the child is not refused as inheritance');
  assertOnlyLoadBearingSetupSql();
});

/**
 * `setupSql` is only for ambient state the model cannot declare: a modeled schema is created by
 * the model's own build. This non-live pin guards the exact cleanup: the two schema-only creates
 * go away, while every other scene's raw SQL and the load-bearing `column-attributes` pair stay
 * byte-identical. It is called from a test that runs without PostgreSQL, where the live leg skips.
 */
function assertOnlyLoadBearingSetupSql(): void {
  const expectedSetupSql: Record<string, string> = {
    'alter-policy-in-place':
      "DO $do$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'alter_policy_auditor') THEN EXECUTE 'CREATE ROLE alter_policy_auditor'; END IF; END $do$;\nDO $do$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'alter_policy_reader') THEN EXECUTE 'CREATE ROLE alter_policy_reader'; END IF; END $do$;",
    'column-attributes':
      'CREATE SCHEMA app;\nCREATE COLLATION app."User_C" (provider = libc, locale = \'C\');',
    'constraint-backed-index-comments':
      "CREATE TABLE public.cbi (a integer PRIMARY KEY, b integer UNIQUE);\nCOMMENT ON INDEX public.cbi_pkey IS 'pk index comment';\nCOMMENT ON INDEX public.cbi_b_key IS 'unique index comment';\nCREATE TABLE public.cbu (a integer);\nCREATE UNIQUE INDEX cbu_a_idx ON public.cbu (a);\nCOMMENT ON INDEX public.cbu_a_idx IS 'using index comment';\nALTER TABLE public.cbu ADD CONSTRAINT cbu_a_key UNIQUE USING INDEX cbu_a_idx;\nCREATE TABLE public.cbx (a int4range, CONSTRAINT cbx_a_excl EXCLUDE USING gist (a WITH &&));\nCOMMENT ON INDEX public.cbx_a_excl IS 'exclusion index comment';",
    'exclusion-constraint-round-trip':
      'CREATE EXTENSION IF NOT EXISTS pg_trgm;\nCREATE EXTENSION IF NOT EXISTS btree_gist;',
    'extension-member-filter':
      "CREATE EXTENSION IF NOT EXISTS pg_buffercache WITH SCHEMA public;\nCREATE TABLE public.extension_member_table (id integer NOT NULL, label text NOT NULL, CONSTRAINT extension_member_table_pkey PRIMARY KEY (id), CONSTRAINT extension_member_table_label_check CHECK (label <> ''));\nCREATE INDEX extension_member_table_label_idx ON public.extension_member_table (label);\nCREATE SEQUENCE public.extension_member_sequence;\nCREATE FUNCTION public.extension_member_trigger_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;\nCREATE TRIGGER extension_member_trigger BEFORE INSERT ON public.extension_member_table FOR EACH ROW EXECUTE FUNCTION public.extension_member_trigger_fn();\nCREATE VIEW public.extension_member_view AS SELECT id, label FROM public.extension_member_table;\nCREATE RULE extension_member_rule AS ON INSERT TO public.extension_member_view DO INSTEAD NOTHING;\nALTER EXTENSION pg_buffercache ADD TABLE public.extension_member_table;\nCREATE POLICY extension_member_policy ON public.extension_member_table USING (id > 0);\nALTER EXTENSION pg_buffercache ADD SEQUENCE public.extension_member_sequence;\nALTER EXTENSION pg_buffercache ADD VIEW public.extension_member_view;\nALTER EXTENSION pg_buffercache ADD FUNCTION public.extension_member_trigger_fn();",
    'inherits-refusal':
      'CREATE TABLE public.inh_parent (id integer);\nCREATE TABLE public.inh_child (payload text) INHERITS (public.inh_parent);',
    'introspection-flags':
      "CREATE UNLOGGED TABLE public.flag_unlogged (x integer);\nCREATE TABLE public.flag_generated (a integer DEFAULT 1, b integer GENERATED ALWAYS AS (a * 2) STORED);\nCREATE TABLE public.flag_indexed (a integer, b integer, c integer);\nCREATE INDEX flag_expr_idx ON public.flag_indexed USING btree ((a + b));\nCREATE INDEX flag_partial_idx ON public.flag_indexed USING btree (a) WHERE (a > 0);\nCREATE INDEX flag_include_idx ON public.flag_indexed USING btree (a) INCLUDE (b);\nCREATE INDEX flag_invalid_idx ON public.flag_indexed USING btree (c);\nUPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = 'public.flag_invalid_idx'::regclass;\nCREATE TABLE public.flag_partitioned (k integer, v text) PARTITION BY RANGE (k);\nCREATE TABLE public.flag_partitioned_1 PARTITION OF public.flag_partitioned FOR VALUES FROM (0) TO (10);",
    'introspection-flags-constraints':
      'CREATE TABLE public.flag_check (a integer);\nALTER TABLE public.flag_check ADD CHECK (a > 0) NO INHERIT;\nCREATE TABLE public.flag_excl (id integer, during tsrange, EXCLUDE USING gist (during WITH &&));\nCREATE TABLE public.flag_parent (id integer PRIMARY KEY);\nCREATE TABLE public.flag_fk (parent_id integer REFERENCES public.flag_parent (id) MATCH FULL);\nCREATE TABLE public.flag_unique (a integer, b integer, UNIQUE (a) INCLUDE (b));',
    'introspection-flags-constraints-15':
      'CREATE TABLE public.flag_parent (id integer PRIMARY KEY);\nCREATE TABLE public.flag_fkcols (parent_id integer REFERENCES public.flag_parent (id) ON DELETE SET NULL (parent_id));\nCREATE TABLE public.flag_nnd (a integer, UNIQUE NULLS NOT DISTINCT (a));',
    'introspection-flags-constraints-18':
      'CREATE EXTENSION IF NOT EXISTS btree_gist;\nCREATE TABLE public.flag_nn (c integer, d integer);\nALTER TABLE public.flag_nn ADD CONSTRAINT flag_nn_c_not_null NOT NULL c NOT VALID;\nALTER TABLE public.flag_nn ADD CONSTRAINT flag_nn_d_not_null NOT NULL d NO INHERIT;\nCREATE TABLE public.flag_pk (id integer, during tsrange);\nALTER TABLE public.flag_pk ADD CONSTRAINT flag_pk_pkey PRIMARY KEY (id, during WITHOUT OVERLAPS);\nCREATE TABLE public.flag_unique_period (id integer NOT NULL, during tsrange NOT NULL);\nALTER TABLE public.flag_unique_period ADD CONSTRAINT flag_unique_period_key UNIQUE (id, during WITHOUT OVERLAPS);\nCREATE TABLE public.flag_fk_period (parent_id integer, parent_during tsrange);\nALTER TABLE public.flag_fk_period ADD CONSTRAINT flag_fk_period_fkey FOREIGN KEY (parent_id, PERIOD parent_during) REFERENCES public.flag_pk (id, PERIOD during);',
    'introspection-flags-nulls-not-distinct':
      'CREATE TABLE public.flag_nulls (a integer);\nCREATE UNIQUE INDEX flag_nulls_idx ON public.flag_nulls USING btree (a) NULLS NOT DISTINCT;',
    'like-refusal':
      'CREATE TABLE public.like_source (id integer, label text);\nCREATE TABLE public.like_copy (LIKE public.like_source);',
    'matview-index-comment-round-trip':
      "CREATE MATERIALIZED VIEW public.mv_comment AS SELECT 1 AS id WITH NO DATA;\nCREATE INDEX mv_comment_id_idx ON public.mv_comment (id);\nCOMMENT ON INDEX public.mv_comment_id_idx IS 'matview index comment';",
    'object-privileges':
      'DO $$ BEGIN\n  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = \'Priv App User\') THEN\n    CREATE ROLE "Priv App User";\n  END IF;\nEND $$;',
    'programmable-privileges':
      "DO $$ BEGIN\n  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN\n    CREATE ROLE app_user;\n  END IF;\nEND $$;",
    'programmable-refusals':
      "CREATE TABLE public.refuse_t (id integer);\nCREATE VIEW public.refuse_v AS SELECT id FROM public.refuse_t;\nCREATE FUNCTION public.refuse_fn() RETURNS trigger LANGUAGE plpgsql\nAS $$ BEGIN RETURN NEW; END $$;\nCREATE TRIGGER refuse_args AFTER INSERT ON public.refuse_t\nFOR EACH ROW EXECUTE FUNCTION public.refuse_fn('one');\nCREATE TRIGGER refuse_instead INSTEAD OF INSERT ON public.refuse_v\nFOR EACH ROW EXECUTE FUNCTION public.refuse_fn();\nCREATE RULE refuse_action AS ON INSERT TO public.refuse_t\nDO ALSO INSERT INTO public.refuse_t VALUES (NEW.id);\nCREATE AGGREGATE public.refuse_agg(integer) (SFUNC = int4pl, STYPE = integer);",
    'partition-child-guards':
      "CREATE TABLE public.part (k integer, payload text) PARTITION BY RANGE (k);\nCREATE TABLE public.part_1 PARTITION OF public.part FOR VALUES FROM (0) TO (10);\nALTER TABLE public.part ADD CONSTRAINT part_payload_check CHECK (payload <> '');\nALTER TABLE public.part_1 ADD CONSTRAINT part_1_payload_check CHECK (payload <> '');\nCREATE INDEX part_1_payload_idx ON public.part_1 (payload);\nALTER TABLE public.part_1 ADD CONSTRAINT part_1_pkey PRIMARY KEY (k);",
    'sql-body-refusal':
      'CREATE FUNCTION public.refuse_atomic() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;',
  };
  const modeledSchemaScenes = ['non-public-index-drop', 'introspection-tracer'];

  const actualSetupSql: Record<string, string> = {};
  for (const scene of scenes) {
    if (scene.setupSql === undefined) continue;
    if (modeledSchemaScenes.includes(scene.name) && scene.setupSql === '') continue;
    actualSetupSql[scene.name] = scene.setupSql;
  }
  const unexpected = Object.keys(actualSetupSql)
    .filter((name) => !(name in expectedSetupSql))
    .sort();
  const missing = Object.keys(expectedSetupSql)
    .filter((name) => !(name in actualSetupSql))
    .sort();
  const changed = Object.keys(expectedSetupSql)
    .filter((name) => name in actualSetupSql && actualSetupSql[name] !== expectedSetupSql[name])
    .sort();
  assert.deepEqual(
    { unexpected, missing, changed },
    { unexpected: [], missing: [], changed: [] },
    'no other scene setup SQL may appear, disappear or change',
  );

  for (const name of modeledSchemaScenes) {
    const scene = scenes.find((candidate) => candidate.name === name);
    assert.ok(scene !== undefined, `${name} is part of the live corpus`);
    assert.equal(scene.setupSql ?? '', '', `${name} must not create a modeled schema in setup SQL`);
  }

  const columnAttributes = scenes.find((candidate) => candidate.name === 'column-attributes');
  assert.ok(
    columnAttributes?.setupSql?.includes('CREATE SCHEMA app;'),
    'column-attributes still creates the app schema in setup SQL',
  );
  assert.ok(
    columnAttributes?.setupSql?.includes(
      'CREATE COLLATION app."User_C" (provider = libc, locale = \'C\');',
    ),
    'column-attributes still creates the app collation in setup SQL',
  );

  for (const name of ['extension-round-trip', 'export-round-trip']) {
    const scene = scenes.find((candidate) => candidate.name === name);
    assert.ok(scene !== undefined, `${name} is part of the live corpus`);
    assert.equal(scene.setupSql, undefined, `${name} still declares no setup SQL`);
  }
}

test('the matview-index-comment-round-trip scene stages a matview index comment and asserts catalog introspection', () => {
  const scene = scenes.find((candidate) => candidate.name === 'matview-index-comment-round-trip');
  assert.ok(scene !== undefined, 'matview-index-comment-round-trip is part of the live corpus');
  for (const model of [scene.baseline, scene.target]) {
    assert.deepEqual(model.tables, []);
    assert.deepEqual(model.views, []);
    assert.deepEqual(model.sequences, []);
    assert.deepEqual(model.extensions, []);
  }
  assert.ok(
    scene.setupSql?.includes(
      "COMMENT ON INDEX public.mv_comment_id_idx IS 'matview index comment';",
    ),
    'setup SQL stages the matview index comment',
  );
  assert.deepEqual(scene.introspection, { assert: 'matches-import' });
  assert.deepEqual(scene.introspectionIgnore, ['view.columns', 'view.dependsOn']);
  assert.ok((scene.importChecks ?? []).length > 0, 'the scene asserts its imports');
});

/** The base URI, checked to be a `postgresql:` URI that names a database. */
function validateBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('SCHEMAMILL_TEST_PG_URL is not a URL');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('SCHEMAMILL_TEST_PG_URL must be a postgresql:// URI');
  }
  if (parsed.pathname.length <= 1) {
    throw new Error('SCHEMAMILL_TEST_PG_URL must name a database, such as /postgres');
  }
  return raw;
}

/** Proves the server answers before any scene runs; a set-but-dead URL fails loudly here. */
async function assertReachable(baseUrl: string): Promise<void> {
  try {
    await psql(baseUrl, ['-tA', '-c', 'select 1']);
  } catch (error) {
    throw new Error(
      `SCHEMAMILL_TEST_PG_URL is set but PostgreSQL is unreachable: ${reason(error)}`,
      {
        cause: error,
      },
    );
  }
}

/** A one-column compression reset: `pglz` in the baseline, absent in the target. */
function compressionResetPlan(): Plan {
  const modelWith = (compression?: 'pglz'): Model => ({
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
  return plan(modelWith('pglz'), modelWith());
}

/**
 * The detected-major render probe: the production value from `introspectLive(baseUrl)` reaches
 * the compression refusal as guidance, which still refuses at the declared target of 13 and adds
 * a clause naming the connected server. At the server's own target the same input emits exactly
 * the SQL it would without the guidance, so `targetVersion` stays the sole emission authority.
 */
function assertDetectedMajorGuidance(serverMajor: number, detectedMajor: number): void {
  const reset = compressionResetPlan();
  let refusal: string | undefined;
  try {
    renderSql(reset, { targetVersion: 13, detectedMajor });
  } catch (error) {
    if (!(error instanceof RenderRefusalError)) throw error;
    refusal = error.message;
  }
  const clause =
    detectedMajor >= 14
      ? `; connected server ${detectedMajor} could accept this form`
      : `; connected server ${detectedMajor} also refuses this form`;
  assert.equal(
    refusal,
    'refusing to render for PostgreSQL 13: SET COMPRESSION default on public.t column c needs PostgreSQL 14 or newer' +
      clause,
    'the production-detected major reaches the compression refusal as guidance',
  );
  if (serverMajor >= 14) {
    assert.equal(
      renderSql(reset, { targetVersion: serverMajor, detectedMajor }),
      renderSql(reset, { targetVersion: serverMajor }),
      'the connected server never becomes the emission authority',
    );
  }
}

/**
 * One scene's whole round trip, against fresh databases named after the scene and this run's
 * token, so concurrent runs against one cluster never touch each other's databases.
 */
async function runScene(
  baseUrl: string,
  workDir: string,
  scene: LiveScene,
  serverMajor: number,
  detectedMajor: number,
): Promise<void> {
  const slug = scene.name.replace(/[^a-z0-9]+/g, '_');
  const appliedDb = `schemamill_w6_${slug}_${runToken}`;
  const targetDb = `${appliedDb}_target`;
  const appliedUrl = withDatabase(baseUrl, appliedDb);
  const targetUrl = withDatabase(baseUrl, targetDb);

  try {
    await dropDatabase(baseUrl, appliedDb);
    await dropDatabase(baseUrl, targetDb);
    await createDatabase(baseUrl, appliedDb);
    await createDatabase(baseUrl, targetDb);

    const files = await writeSceneFiles(workDir, slug, scene, serverMajor);
    assertPlanChecks(scene, serverMajor, detectedMajor);
    const captured = new Map<string, string>();

    if (files.setup !== undefined) {
      await applyFile(appliedUrl, files.setup);
      await applyFile(targetUrl, files.setup);
    }
    await applyFile(appliedUrl, files.baselineBuild);
    await assertChecks(appliedUrl, scene.baselineChecks ?? [], captured);
    await applyFile(targetUrl, files.targetBuild);
    await assertChecks(targetUrl, scene.targetChecks ?? [], captured);
    await applyFile(appliedUrl, files.migration);
    for (const probe of scene.probes ?? []) {
      await psql(appliedUrl, ['-c', probe]);
    }
    await assertChecks(appliedUrl, scene.checks ?? [], captured);

    const appliedDump = await dump(appliedUrl, scene.dumpArgs);
    const targetDump = await dump(targetUrl, scene.dumpArgs);
    await writeFile(files.appliedDump, appliedDump, 'utf8');
    await writeFile(files.targetDump, targetDump, 'utf8');

    const applied = await importDump(appliedDump);
    const expected = await importDump(targetDump);

    assertNoErrors(`${appliedDb}: imported after the migration`, applied);
    assertNoErrors(`${targetDb}: imported from the target model's build`, expected);
    assertSequencesRetained(`${appliedDb}: imported after the migration`, scene, applied);
    assertSequencesRetained(`${targetDb}: imported from the target model's build`, scene, expected);
    assertIdentitiesRetained(`${appliedDb}: imported after the migration`, scene, applied);
    assertIdentitiesRetained(
      `${targetDb}: imported from the target model's build`,
      scene,
      expected,
    );
    assertExtensionsRetained(`${appliedDb}: imported after the migration`, scene, applied);
    assertExtensionsRetained(
      `${targetDb}: imported from the target model's build`,
      scene,
      expected,
    );
    assertImportChecks(`${appliedDb}: imported after the migration`, scene, applied, 'applied');
    assertImportChecks(
      `${targetDb}: imported from the target model's build`,
      scene,
      expected,
      'target',
    );
    assertCrossImportChecks(scene, applied, expected);

    const expectedForms = scene.expectedUnsupportedForms ?? [];
    for (const [side, result] of [
      ['applied', applied],
      ['target', expected],
    ] as const) {
      assertExpectedUnsupportedForms(
        `${scene.name}: the ${side} import`,
        expectedForms,
        result.model,
      );
    }
    assert.deepEqual(
      diff(
        withoutExpectedUnsupportedForms(applied.model, expectedForms),
        withoutExpectedUnsupportedForms(expected.model, expectedForms),
      ),
      [],
      `${scene.name}: the migrated database does not match the database built from the target model`,
    );

    if (scene.introspection !== undefined) {
      await assertIntrospection(
        appliedUrl,
        scene.name,
        applied,
        scene.introspection,
        scene.introspectionIgnore ?? [],
      );
    }
  } finally {
    await dropDatabase(baseUrl, appliedDb);
    await dropDatabase(baseUrl, targetDb);
  }
}

/**
 * The scene the two transaction tests corrupt. `primary-key-add`'s plan is the smallest
 * corruptible shape in the corpus: exactly two steps, `alter-column` (`SET NOT NULL`) then
 * `add-primary-key`, so retargeting the second statement at a missing relation fails only after
 * a real catalog effect has succeeded. The ordinary scene run pins the same two kinds through
 * its plan check; the transaction tests re-pin them so a planner change cannot quietly turn the
 * corruption into a no-op.
 */
function transactionScene(): LiveScene {
  const scene = scenes.find((candidate) => candidate.name === 'primary-key-add');
  assert.ok(scene !== undefined, 'the primary-key-add scene is part of the live corpus');
  return scene;
}

/**
 * The scene the concurrent falsification wraps. `index-concurrently`'s migration is the
 * corpus's only multi-group render — a transactional column add, a standalone
 * `CREATE INDEX CONCURRENTLY`, then a transactional index create — so wrapping the concurrent
 * line changes exactly the wrapper lines around one statement.
 */
function concurrentScene(): LiveScene {
  const scene = scenes.find((candidate) => candidate.name === 'index-concurrently');
  assert.ok(scene !== undefined, 'the index-concurrently scene is part of the live corpus');
  return scene;
}

/** The rendered migration for `scene` with exactly one statement corrupted. */
interface CorruptedMigration {
  /** The migration SQL, one statement retargeted at `missing`. */
  readonly sql: string;
  /** The relation the corrupted statement names, which never exists. */
  readonly missing: string;
}

/**
 * The relation the transaction tests retarget the scene's last statement at. A fresh baseline
 * database never contains it, so the statement fails deterministically with SQLSTATE 42P01
 * (`relation "…" does not exist`) after every earlier statement in the file has succeeded.
 */
const MISSING_RELATION = 'public.t_missing';

/**
 * Renders `scene`'s migration for `serverMajor` — the server that will apply it — and corrupts
 * exactly its last statement: the table reference is replaced with `missing`, a relation that
 * does not exist, so PostgreSQL fails the statement with `relation "…" does not exist`. The
 * plan is pinned first — two steps, `alter-column` then `add-primary-key` — and the corruption
 * is pinned to change exactly one rendered line, so the failure is attributable to the
 * retargeted statement and nothing else.
 */
function corruptLastStatement(
  scene: LiveScene,
  missing: string,
  serverMajor: number,
): CorruptedMigration {
  const steps = plan(scene.baseline, scene.target).steps;
  assert.deepEqual(
    steps.map((step) => step.kind),
    ['alter-column', 'add-primary-key'],
    `${scene.name}: the transaction tests require the two-step shape`,
  );

  const lines = renderSql(plan(scene.baseline, scene.target), {
    targetVersion: serverMajor,
    baseline: scene.baseline,
  }).split('\n');
  const commit = lines.lastIndexOf('COMMIT;');
  assert.ok(commit > 0, `${scene.name}: the rendered migration must end with COMMIT;`);
  const statement = lines[commit - 1]!;
  const match = /^ALTER TABLE (\S+) (.*)$/.exec(statement);
  assert.ok(match !== null, `${scene.name}: the last statement must retarget a table`);
  assert.equal(match[1], 'public.t', `${scene.name}: the last statement targets public.t`);

  const corrupted = [...lines];
  corrupted[commit - 1] = `ALTER TABLE ${missing} ${match[2]!}`;
  let differing = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== corrupted[index]) differing += 1;
  }
  assert.equal(differing, 1, `${scene.name}: exactly one statement may be corrupted`);
  return { sql: corrupted.join('\n'), missing };
}

/** Applies `path` with `ON_ERROR_STOP=1`, expecting `psql` to refuse it; returns the failure. */
async function applyExpectingFailure(url: string, path: string): Promise<string> {
  try {
    await applyFile(url, path);
  } catch (error) {
    return reason(error);
  }
  throw new Error(`psql applied ${path}, but the corrupted migration must fail`);
}

/**
 * The rollback proof: build a fresh database from the scene's baseline, dump and import it as
 * the reference, apply the corrupted migration, require the failure to name the missing
 * relation, then re-dump, import, and require an empty diff against the baseline. The file
 * opened a transaction and never reached `COMMIT;`, so the connection close must have rolled
 * back the statement that succeeded before the failure — zero partial effect.
 */
async function assertRollbackLeavesNoPartialEffect(
  baseUrl: string,
  workDir: string,
  serverMajor: number,
): Promise<void> {
  const scene = transactionScene();
  const database = `schemamill_w6_txn_rollback_${runToken}`;
  const url = withDatabase(baseUrl, database);

  try {
    await dropDatabase(baseUrl, database);
    await createDatabase(baseUrl, database);

    const baselineFile = join(workDir, 'rollback.baseline.sql');
    await writeFile(
      baselineFile,
      renderSql(plan(EMPTY_MODEL, scene.baseline), {
        targetVersion: serverMajor,
        baseline: EMPTY_MODEL,
      }),
      'utf8',
    );
    await applyFile(url, baselineFile);
    const baseline = await importDump(await dump(url, scene.dumpArgs));
    assertNoErrors(`${database}: the baseline before the corrupted migration`, baseline);

    const corrupted = corruptLastStatement(scene, MISSING_RELATION, serverMajor);
    const migrationFile = join(workDir, 'rollback.corrupted.sql');
    await writeFile(migrationFile, corrupted.sql, 'utf8');
    const failure = await applyExpectingFailure(url, migrationFile);
    assert.ok(
      failure.includes(`relation "${corrupted.missing}" does not exist`),
      `${database}: the apply failed for the wrong reason: ${failure}`,
    );

    const after = await importDump(await dump(url, scene.dumpArgs));
    assertNoErrors(`${database}: the redump after the failed migration`, after);
    assert.deepEqual(
      diff(baseline.model, after.model),
      [],
      `${database}: the failed migration left partial state behind`,
    );
  } finally {
    await dropDatabase(baseUrl, database);
  }
}

/**
 * The falsification: apply the same corrupted migration to a freshly rebuilt baseline database
 * with every line exactly equal to `BEGIN;` or `COMMIT;` stripped. The same missing relation
 * must fail the run, and the earlier statement's effect must still be readable from the
 * catalog — `public.t.id` is NOT NULL — while the failing statement added no primary key. The
 * two runs differ only in the wrapper lines, so the rollback proof's empty diff is attributable
 * to them; without them the failure leaves partial state behind.
 */
async function assertStrippedWrappersLeavePartialEffect(
  baseUrl: string,
  workDir: string,
  serverMajor: number,
): Promise<void> {
  const scene = transactionScene();
  const database = `schemamill_w6_txn_stripped_${runToken}`;
  const url = withDatabase(baseUrl, database);

  try {
    await dropDatabase(baseUrl, database);
    await createDatabase(baseUrl, database);

    const baselineFile = join(workDir, 'stripped.baseline.sql');
    await writeFile(
      baselineFile,
      renderSql(plan(EMPTY_MODEL, scene.baseline), {
        targetVersion: serverMajor,
        baseline: EMPTY_MODEL,
      }),
      'utf8',
    );
    await applyFile(url, baselineFile);

    const corrupted = corruptLastStatement(scene, MISSING_RELATION, serverMajor);
    const allLines = corrupted.sql.split('\n');
    assert.deepEqual(
      allLines.filter((line) => line === 'BEGIN;' || line === 'COMMIT;'),
      ['BEGIN;', 'COMMIT;'],
      `${database}: the corrupted migration carries exactly one wrapper pair`,
    );
    const stripped = allLines.filter((line) => line !== 'BEGIN;' && line !== 'COMMIT;').join('\n');
    const migrationFile = join(workDir, 'stripped.corrupted.sql');
    await writeFile(migrationFile, stripped, 'utf8');

    const failure = await applyExpectingFailure(url, migrationFile);
    assert.ok(
      failure.includes(`relation "${corrupted.missing}" does not exist`),
      `${database}: the apply failed for the wrong reason: ${failure}`,
    );
    assert.equal(
      await query(
        url,
        "select is_nullable from information_schema.columns where table_schema = 'public'" +
          " and table_name = 't' and column_name = 'id'",
      ),
      'NO',
      `${database}: the statement before the failure must have persisted`,
    );
    assert.equal(
      await query(
        url,
        'select count(*) from pg_constraint' +
          " where conrelid = 'public.t'::regclass and contype = 'p'",
      ),
      '0',
      `${database}: the failing statement itself must not have applied`,
    );
  } finally {
    await dropDatabase(baseUrl, database);
  }
}

/**
 * The concurrent falsification: apply `index-concurrently`'s concurrent statement wrapped in
 * `BEGIN;`/`COMMIT;` to a freshly built baseline and require real PostgreSQL to refuse the run
 * — `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block — then apply the same
 * statement bare and require the index to become valid. The two runs differ only in the
 * wrapper lines, so the scene's bare render is load-bearing: without the standalone group the
 * concurrent build cannot apply at all. The rendered line is pinned first, including the blank
 * lines that make it a group of its own, so a renderer change cannot quietly turn the proof
 * into a no-op.
 */
async function assertConcurrentBuildRejectsWrapping(
  baseUrl: string,
  workDir: string,
  serverMajor: number,
): Promise<void> {
  const scene = concurrentScene();
  const database = `schemamill_w6_concurrent_wrapped_${runToken}`;
  const url = withDatabase(baseUrl, database);

  try {
    await dropDatabase(baseUrl, database);
    await createDatabase(baseUrl, database);

    const baselineFile = join(workDir, 'concurrent.baseline.sql');
    await writeFile(
      baselineFile,
      renderSql(plan(EMPTY_MODEL, scene.baseline), {
        targetVersion: serverMajor,
        baseline: EMPTY_MODEL,
      }),
      'utf8',
    );
    await applyFile(url, baselineFile);

    const lines = renderSql(plan(scene.baseline, scene.target), {
      targetVersion: serverMajor,
      baseline: scene.baseline,
    }).split('\n');
    const concurrent = lines.filter((line) => line.startsWith('CREATE INDEX CONCURRENTLY '));
    assert.equal(concurrent.length, 1, `${scene.name}: exactly one concurrent statement renders`);
    const statement = concurrent[0]!;
    const position = lines.indexOf(statement);
    assert.ok(position > 0, `${scene.name}: the concurrent statement is not the first line`);
    assert.equal(
      lines[position - 1],
      '',
      `${scene.name}: the concurrent statement opens a group of its own`,
    );
    assert.equal(
      lines[position + 1],
      '',
      `${scene.name}: the concurrent statement closes a group of its own`,
    );

    const wrappedFile = join(workDir, 'concurrent.wrapped.sql');
    await writeFile(wrappedFile, `BEGIN;\n${statement}\nCOMMIT;\n`, 'utf8');
    const failure = await applyExpectingFailure(url, wrappedFile);
    assert.ok(
      failure.startsWith('psql failed (exit '),
      `${database}: psql must exit non-zero for the wrapped build: ${failure}`,
    );
    assert.ok(
      failure.includes('cannot run inside a transaction block'),
      `${database}: the wrapped build failed for the wrong reason: ${failure}`,
    );
    assert.equal(
      await query(
        url,
        "select count(*) from pg_class where relname = 'accounts_email_idx' and relkind = 'i'",
      ),
      '0',
      `${database}: the refused build must not leave an index behind`,
    );

    const bareFile = join(workDir, 'concurrent.bare.sql');
    await writeFile(bareFile, `${statement}\n`, 'utf8');
    await applyFile(url, bareFile);
    assert.equal(
      await query(
        url,
        "select indisvalid from pg_index where indexrelid = 'public.accounts_email_idx'::regclass",
      ),
      't',
      `${database}: the same statement without wrappers must build a valid index`,
    );
  } finally {
    await dropDatabase(baseUrl, database);
  }
}

/**
 * Baseline occupancy against a real server: build the scene's baseline so PostgreSQL
 * materializes its unnamed index as `t_a_idx`, then apply the twin plan rendered *without* the
 * guard — the name must fail at apply with a duplicate relation. The accepted plan, rendered with
 * the baseline, must then apply to the same database and leave both indexes in place.
 */
async function assertBaselineOccupancyRefusal(
  baseUrl: string,
  workDir: string,
  serverMajor: number,
): Promise<void> {
  const scene = scenes.find((candidate) => candidate.name === 'baseline-index-occupancy');
  assert.ok(scene !== undefined, 'the baseline-index-occupancy scene is part of the live corpus');
  const database = `schemamill_w6_baseline_occupancy_${runToken}`;
  const url = withDatabase(baseUrl, database);
  const indexes = () =>
    query(
      url,
      "select coalesce(string_agg(indexname, ',' order by indexname), '') from pg_indexes" +
        " where schemaname = 'public' and tablename = 't'",
    );

  try {
    await dropDatabase(baseUrl, database);
    await createDatabase(baseUrl, database);

    const baselineFile = join(workDir, 'baseline-occupancy.baseline.sql');
    await writeFile(
      baselineFile,
      renderSql(plan(EMPTY_MODEL, scene.baseline), {
        targetVersion: serverMajor,
        baseline: EMPTY_MODEL,
      }),
      'utf8',
    );
    await applyFile(url, baselineFile);
    assert.equal(
      await indexes(),
      't_a_idx',
      `${database}: the baseline must materialize the unnamed index as t_a_idx`,
    );

    // Rendering without a baseline is the pre-guard behavior: the twin's create reaches psql.
    const twin = baselineOccupancyRefusedTarget();
    const twinSql = renderSql(plan(scene.baseline, twin), { targetVersion: serverMajor });
    assert.match(twinSql, /CREATE INDEX t_a_idx ON public\.t USING btree \(b\);/u);
    const twinFile = join(workDir, 'baseline-occupancy.twin.sql');
    await writeFile(twinFile, twinSql, 'utf8');
    const failure = await applyExpectingFailure(url, twinFile);
    assert.ok(
      failure.includes('relation "t_a_idx" already exists'),
      `${database}: the twin failed for the wrong reason: ${failure}`,
    );
    assert.equal(
      await indexes(),
      't_a_idx',
      `${database}: the refused twin must leave the baseline index untouched`,
    );

    const acceptedFile = join(workDir, 'baseline-occupancy.accepted.sql');
    await writeFile(
      acceptedFile,
      renderSql(plan(scene.baseline, scene.target), {
        targetVersion: serverMajor,
        baseline: scene.baseline,
      }),
      'utf8',
    );
    await applyFile(url, acceptedFile);
    assert.equal(
      await indexes(),
      't_a_idx,t_b_idx',
      `${database}: the accepted plan must apply and leave both indexes`,
    );
  } finally {
    await dropDatabase(baseUrl, database);
  }
}

/** The SQL files one scene runs through, and where its dumps land for inspection. */
interface SceneFiles {
  /** Raw setup SQL applied to both databases before their builds, when the scene declares it. */
  readonly setup?: string;
  readonly baselineBuild: string;
  readonly targetBuild: string;
  readonly migration: string;
  readonly appliedDump: string;
  readonly targetDump: string;
}

/** Writes the scene's SQL files into `workDir`, every render targeting `serverMajor`. */
async function writeSceneFiles(
  workDir: string,
  slug: string,
  scene: LiveScene,
  serverMajor: number,
): Promise<SceneFiles> {
  const setup = scene.setupSql === undefined ? undefined : join(workDir, `${slug}.setup.sql`);
  if (setup !== undefined) await writeFile(setup, `${scene.setupSql}\n`, 'utf8');
  const baselineBuild = join(workDir, `${slug}.baseline.build.sql`);
  const targetBuild = join(workDir, `${slug}.target.build.sql`);
  const migration = join(workDir, `${slug}.migrate.sql`);
  await writeFile(
    baselineBuild,
    renderSql(plan(EMPTY_MODEL, scene.baseline), {
      targetVersion: serverMajor,
      baseline: EMPTY_MODEL,
    }),
    'utf8',
  );
  const targetSql = renderSql(plan(EMPTY_MODEL, scene.target), {
    targetVersion: serverMajor,
    baseline: EMPTY_MODEL,
  });
  const targetExtras = scene.targetExtraSql === undefined ? '' : `${scene.targetExtraSql}\n`;
  await writeFile(targetBuild, `${targetSql}${targetExtras}`, 'utf8');
  await writeFile(
    migration,
    renderSql(plan(scene.baseline, scene.target), {
      targetVersion: serverMajor,
      baseline: scene.baseline,
    }),
    'utf8',
  );
  return {
    ...(setup === undefined ? {} : { setup }),
    baselineBuild,
    targetBuild,
    migration,
    appliedDump: join(workDir, `${slug}.applied.dump.sql`),
    targetDump: join(workDir, `${slug}.target.dump.sql`),
  };
}

/**
 * Asserts every catalog fact in order, each with a one-line `psql -tA` comparison. `captured` is
 * shared by the baseline checks and the post-migration checks of one scene, so a scalar the
 * baseline captured before the migration can be compared with the same catalog cell afterwards.
 */
async function assertChecks(
  url: string,
  checks: readonly SceneCheck[],
  captured: Map<string, string>,
): Promise<void> {
  for (const check of checks) {
    const actual = await query(url, check.sql);
    if (check.expected === undefined && check.captureAs === undefined) {
      assert.fail(`${check.description}: a check must assert an expected value or capture one`);
    }
    if (check.expected !== undefined) {
      const expected =
        typeof check.expected === 'function' ? check.expected(captured) : check.expected;
      assert.equal(actual, expected, check.description);
    }
    if (check.captureAs !== undefined) captured.set(check.captureAs, actual);
  }
}

/**
 * Asserts every plan fact in order against `plan(baseline, target)`. Each check also receives
 * the server's major and the production-detected major, so a check that renders can generate
 * the SQL for the same target the harness applies it to and can see the connected-server
 * guidance the same caller would pass.
 */
function assertPlanChecks(scene: LiveScene, serverMajor: number, detectedMajor: number): void {
  const migration = plan(scene.baseline, scene.target);
  for (const check of scene.planChecks ?? []) {
    const failure = check.failure(migration.steps, migration, serverMajor, {
      targetVersion: serverMajor,
      detectedMajor,
      baseline: scene.baseline,
      targetModel: scene.target,
    });
    assert.ok(
      failure === undefined,
      `${scene.name}: ${check.description}${failure === undefined ? '' : `: ${failure}`}`,
    );
  }
}

/**
 * Asserts every import fact in order against one dump's import. The check also sees which
 * database the dump came from, so a fact that holds on one side only — a skip the target
 * carries but the migrated database must not — can still be pinned exactly.
 */
function assertImportChecks(
  what: string,
  scene: LiveScene,
  imported: ReadResult<Model, Diagnostic>,
  source: 'applied' | 'target',
): void {
  for (const check of scene.importChecks ?? []) {
    const failure = check.failure(imported, source);
    assert.ok(
      failure === undefined,
      `${scene.name}: ${what}: ${check.description}${failure === undefined ? '' : `: ${failure}`}`,
    );
  }
}

/**
 * Asserts every cross-import fact in order against both dumps' imports. Cross-import facts are
 * the server-derived equality evidence: both reads come from the same server, each from its own
 * database's dump, so a check can compare them without pinning deparse text. Both reads must be
 * clean first — a scene that declares cross-import checks cannot pass on two failed imports.
 */
function assertCrossImportChecks(
  scene: LiveScene,
  applied: ReadResult<Model, Diagnostic>,
  target: ReadResult<Model, Diagnostic>,
): void {
  const checks = scene.crossImportChecks ?? [];
  if (checks.length === 0) return;
  for (const [side, result] of [
    ['applied', applied],
    ['target', target],
  ] as const) {
    const errors = result.diagnostics
      .filter((diagnostic) => diagnostic.kind === 'error')
      .map((diagnostic) => diagnostic.message);
    assert.deepEqual(
      errors,
      [],
      `${scene.name}: the ${side} import reported errors; cross-import checks need two clean imports`,
    );
  }
  for (const check of checks) {
    const failure = check.failure(applied, target);
    assert.ok(
      failure === undefined,
      `${scene.name}: ${check.description}${failure === undefined ? '' : `: ${failure}`}`,
    );
  }
}

/**
 * Pins every refusal marker the scene declares on one dump's import. Form and detail are exact,
 * and a source position must exist, but its values are deliberately not compared: `pg_dump`
 * deparses the same clause at a different line and offset on each server major. The refusal
 * itself is never softened — only the final diff omits an identical marker on both sides.
 */
function assertExpectedUnsupportedForms(
  what: string,
  expectedForms: readonly ExpectedUnsupportedForm[],
  imported: Model,
): void {
  for (const expected of expectedForms) {
    const entry = imported.tables.find(
      (candidate) => `${candidate.schema}.${candidate.name}` === expected.table,
    );
    assert.ok(entry !== undefined, `${what}: ${expected.table} is imported`);
    assert.deepEqual(
      entry.unsupportedForms?.map((marker) => ({ form: marker.form, detail: marker.detail })),
      [{ form: expected.form, detail: expected.detail }],
      `${what}: ${expected.table} carries the expected refusal`,
    );
    assert.ok(
      entry.unsupportedForms?.[0]?.position !== undefined,
      `${what}: ${expected.table} marker carries a source position`,
    );
  }
}

/**
 * A copy of `model` with the scene's declared refusal markers removed, so the final round-trip
 * diff compares everything except evidence that is identical on both sides by construction.
 */
function withoutExpectedUnsupportedForms(
  model: Model,
  expectedForms: readonly ExpectedUnsupportedForm[],
): Model {
  if (expectedForms.length === 0) return model;
  const tables = new Set(expectedForms.map((form) => form.table));
  return {
    ...model,
    tables: model.tables.map((table) => {
      if (!tables.has(`${table.schema}.${table.name}`)) return table;
      const normalized = { ...table } as { -readonly [K in keyof Table]: Table[K] };
      delete normalized.unsupportedForms;
      return normalized;
    }),
  };
}

/**
 * A copy of `model` with the scene's excluded facts removed. The catalog reports typed view
 * output columns and dependency facts that a dump import cannot reproduce, routine owners and
 * ACLs a `--no-owner --no-privileges` dump does not carry, and policy role order a `pg_dump`
 * round trip cannot reproduce; a scene that declares `introspectionIgnore` makes no
 * `matches-import` parity claim for those named facts, so both sides are normalized before the
 * comparison. For `policy.roleOrder` the policy role lists are sorted so membership still
 * compares and only order is excluded. Every other field stays byte-identical.
 */
function withoutIgnoredFacts(model: Model, ignore: readonly IntrospectionIgnore[]): Model {
  if (ignore.length === 0) return model;
  const views = model.views.map((view) => {
    const normalized = { ...view } as { -readonly [K in keyof View]: View[K] };
    if (ignore.includes('view.columns')) delete normalized.columns;
    if (ignore.includes('view.dependsOn')) delete normalized.dependsOn;
    return normalized;
  });
  const routines = model.routines?.map((routine) => {
    const normalized = { ...routine } as { -readonly [K in keyof Routine]: Routine[K] };
    if (ignore.includes('routine.owner')) delete normalized.owner;
    if (ignore.includes('routine.privileges')) delete normalized.privileges;
    return normalized;
  });
  const tables = ignore.includes('policy.roleOrder')
    ? model.tables.map((table) => ({
        ...table,
        policies: table.policies.map((policy) => ({
          ...policy,
          roles: [...policy.roles].sort(),
        })),
      }))
    : model.tables;
  return {
    ...model,
    tables,
    views,
    ...(routines === undefined ? {} : { routines }),
  };
}

/**
 * The scene's live-introspection assertion, consuming the production `catalogReader` through
 * the seam type. The read runs against the migrated database; `matches-import` requires no
 * diagnostics, an empty `diff` against the applied dump's import, and a model deep-equal to
 * that import — the order-significant guard — while `flags` pins the diagnostics list exactly.
 * `ignore` names the facts the scene excludes from that parity, before either comparison.
 */
async function assertIntrospection(
  appliedUrl: string,
  sceneName: string,
  applied: ReadResult<Model, Diagnostic>,
  assertion: SceneIntrospection,
  ignore: readonly IntrospectionIgnore[],
): Promise<void> {
  const reader: CatalogReader<string, Model, Diagnostic> = catalogReader;
  const introspected = await reader.introspect(appliedUrl);
  if (assertion.assert === 'matches-import') {
    const introspectedModel = withoutIgnoredFacts(introspected.model, ignore);
    const appliedModel = withoutIgnoredFacts(applied.model, ignore);
    assert.deepEqual(
      introspected.diagnostics,
      [],
      `${sceneName}: introspection reported diagnostics for a scene the import considers clean`,
    );
    assert.deepEqual(
      diff(introspectedModel, appliedModel),
      [],
      `${sceneName}: the introspected model does not match the applied dump's import`,
    );
    assert.deepEqual(
      introspectedModel,
      appliedModel,
      `${sceneName}: the introspected model is not deep-equal to the applied dump's import`,
    );
    return;
  }
  assert.deepEqual(
    introspected.diagnostics,
    assertion.expected,
    `${sceneName}: introspection diagnostics differ`,
  );
}

/** Asserts that neither dump produced a parse error; skips and flags are allowed. */
function assertNoErrors(what: string, result: ReadResult<Model, Diagnostic>): void {
  const errors = result.diagnostics
    .filter((diagnostic) => diagnostic.kind === 'error')
    .map((diagnostic) => diagnostic.message);
  assert.deepEqual(errors, [], `${what}: the import reported errors`);
}

/**
 * Asserts that every sequence the target model declares survived an import with the same
 * descriptor, compared field by field. The map is keyed by `schema.name`, so an import that
 * drops, moves, or swaps sequences cannot pass by matching descriptors as a set of values;
 * the descriptor comparison covers the data type, every option, and the exact ownership —
 * absent `ownedBy` means unowned and is distinguished from a stated owner. Both dumps describe
 * a database that should end in the scene's target state — the target database is built from
 * it, the applied database is migrated to it — so this guards a sequence import gap that loses
 * or permutes options symmetrically on both sides, where `diff` between the two imports would
 * stay empty while this failure names the scene and the sequence. Baseline-only sequences are
 * exempt, because the migration drops them by design and the diff assertion covers the result.
 * Scenes whose target has no sequences pass vacuously.
 *
 * Also rejects any import diagnostic that names a sequence, except the state-only skips that
 * are expected by design (`setval`, `RESTART`): a sequence dropped or altered by a structural
 * skip has to fail the scene by name, not hide behind an empty diff that both imports agree on.
 */
function assertSequencesRetained(
  what: string,
  scene: LiveScene,
  imported: ReadResult<Model, Diagnostic>,
): void {
  const declared = sequenceByName(scene.target);
  const found = sequenceByName(imported.model);
  const failures: string[] = [];
  for (const [name, descriptor] of declared) {
    const actual = found.get(name);
    if (actual === undefined) {
      failures.push(`${name}: dropped (${describeSequence(descriptor)})`);
    } else if (!sameSequenceDescriptor(descriptor, actual)) {
      failures.push(`${name}: ${describeSequence(descriptor)} became ${describeSequence(actual)}`);
    }
  }
  for (const name of found.keys()) {
    if (!declared.has(name)) {
      failures.push(`${name}: imported a sequence the target model does not declare`);
    }
  }
  assert.deepEqual(failures, [], `${scene.name}: ${what}: sequence retention failed`);
  assert.deepEqual(
    imported.diagnostics
      .filter((diagnostic) => namesSequence(diagnostic.message))
      .filter((diagnostic) => !isSequenceStateSkip(diagnostic.message))
      .map((diagnostic) => `${diagnostic.kind}: ${diagnostic.message}`),
    [],
    `${scene.name}: ${what}: the import named structural sequence problems`,
  );
}

/** Every sequence's `schema.name` key and descriptor, as a map. */
function sequenceByName(model: Model): ReadonlyMap<string, Sequence> {
  return new Map(
    model.sequences.map((sequence) => [`${sequence.schema}.${sequence.name}`, sequence]),
  );
}

/** Whether two descriptors state the same sequence, option by option and ownership exactly. */
function sameSequenceDescriptor(left: Sequence, right: Sequence): boolean {
  return (
    left.dataType === right.dataType &&
    left.increment === right.increment &&
    left.minValue === right.minValue &&
    left.maxValue === right.maxValue &&
    left.start === right.start &&
    left.cache === right.cache &&
    left.cycle === right.cycle &&
    sameSequenceOwner(left.ownedBy, right.ownedBy)
  );
}

/**
 * Whether two ownership states are the same: both absent (unowned), or the same table and
 * column. Unlike an identity's optional sequence name, absent ownership is a state rather than
 * a don't-care, so `undefined` never matches a stated owner.
 */
function sameSequenceOwner(
  left: SequenceOwner | undefined,
  right: SequenceOwner | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.table.schema === right.table.schema &&
    left.table.name === right.table.name &&
    left.column === right.column
  );
}

/** One sequence descriptor as one line, for a failure message. */
function describeSequence(sequence: Sequence): string {
  const owner =
    sequence.ownedBy === undefined
      ? 'none'
      : `${sequence.ownedBy.table.schema}.${sequence.ownedBy.table.name}.${sequence.ownedBy.column}`;
  return (
    `${sequence.dataType} increment=${sequence.increment} min=${sequence.minValue}` +
    ` max=${sequence.maxValue} start=${sequence.start} cache=${sequence.cache}` +
    ` cycle=${sequence.cycle} owned=${owner}`
  );
}

/** Whether a diagnostic's message names a sequence, structurally or through a `setval` call. */
function namesSequence(message: string): boolean {
  const text = message.toLowerCase();
  return text.includes('sequence') || text.includes('setval');
}

/** Whether a sequence diagnostic is state only, which both dumps are allowed to skip. */
function isSequenceStateSkip(message: string): boolean {
  const text = message.toLowerCase();
  return text.includes('setval') || text.includes('(restart)');
}

/**
 * Asserts that every identity column the target model declares survived an import with the
 * same descriptor, compared column by column. The map is keyed by `schema.table.column`, so an
 * import that drops, moves, or swaps an identity cannot pass by matching descriptors as a set
 * of values; the descriptor comparison covers the generation mode, the sequence name, and every
 * option, so a silently changed option fails the scene by column. The nested sequence name
 * compares exactly when both sides state one, mirroring the model's identity equality. Scenes
 * whose target has no identity columns pass vacuously.
 *
 * Also rejects any import diagnostic that names an identity: an identity that is dropped or
 * degraded by a flag or skip has to fail the scene by name, not hide behind an empty diff that
 * both imports would agree on.
 */
function assertIdentitiesRetained(
  what: string,
  scene: LiveScene,
  imported: ReadResult<Model, Diagnostic>,
): void {
  const declared = identityColumns(scene.target);
  const found = identityColumns(imported.model);
  const failures: string[] = [];
  for (const [column, descriptor] of declared) {
    const actual = found.get(column);
    if (actual === undefined) {
      failures.push(`${column}: dropped (${describeIdentity(descriptor)})`);
    } else if (!sameIdentityDescriptor(descriptor, actual)) {
      failures.push(
        `${column}: ${describeIdentity(descriptor)} became ${describeIdentity(actual)}`,
      );
    }
  }
  for (const column of found.keys()) {
    if (!declared.has(column)) {
      failures.push(`${column}: imported an identity the target model does not declare`);
    }
  }
  assert.deepEqual(failures, [], `${scene.name}: ${what}: identity retention failed`);
  assert.deepEqual(
    imported.diagnostics
      .filter((diagnostic) => diagnostic.message.toLowerCase().includes('identity'))
      .map((diagnostic) => `${diagnostic.kind}: ${diagnostic.message}`),
    [],
    `${scene.name}: ${what}: the import named identity problems`,
  );
}

/**
 * Asserts that every extension the target model declares survived an import with the same
 * install schema and comment. The map is keyed by name, so an import that drops, renames, or
 * moves an extension cannot pass by matching descriptors as a set of values. Extra imported
 * extensions are allowed: a scene's `setupSql` may install an ambient one the model does not
 * declare, as `introspection-flags-constraints-18` does with `btree_gist`. Scenes whose target
 * has no extensions still reject any import diagnostic that names one.
 */
function assertExtensionsRetained(
  what: string,
  scene: LiveScene,
  imported: ReadResult<Model, Diagnostic>,
): void {
  const declared = extensionByName(scene.target);
  const found = extensionByName(imported.model);
  const failures: string[] = [];
  for (const [name, expected] of declared) {
    const actual = found.get(name);
    if (actual === undefined) {
      failures.push(`${name}: dropped (${describeExtension(expected)})`);
    } else if (!sameExtensionDescriptor(expected, actual)) {
      failures.push(`${name}: ${describeExtension(expected)} became ${describeExtension(actual)}`);
    }
  }
  assert.deepEqual(failures, [], `${scene.name}: ${what}: extension retention failed`);
  assert.deepEqual(
    imported.diagnostics
      .filter((diagnostic) => diagnostic.message.toLowerCase().includes('extension'))
      .map((diagnostic) => `${diagnostic.kind}: ${diagnostic.message}`),
    [],
    `${scene.name}: ${what}: the import named extension problems`,
  );
}

/** Every extension by name. */
function extensionByName(model: Model): ReadonlyMap<string, Extension> {
  return new Map(model.extensions.map((extension) => [extension.name, extension]));
}

/** Whether two extensions state the same install schema and comment. */
function sameExtensionDescriptor(left: Extension, right: Extension): boolean {
  return left.schema === right.schema && left.comment === right.comment;
}

/** One extension descriptor as one line, for a failure message. */
function describeExtension(extension: Extension): string {
  return `schema=${extension.schema} comment=${JSON.stringify(extension.comment)}`;
}

/** Every identity column's `schema.table.column` key and descriptor, as a map. */
function identityColumns(model: Model): ReadonlyMap<string, Identity> {
  const columns = new Map<string, Identity>();
  for (const table of model.tables) {
    for (const column of table.columns) {
      if (column.identity === undefined) continue;
      columns.set(`${table.schema}.${table.name}.${column.name}`, column.identity);
    }
  }
  return columns;
}

/**
 * Whether two descriptors state the same identity. The nested sequence name is a don't-care
 * when either side omits it — a target that does not name the sequence lets PostgreSQL choose
 * the name — and must match exactly when both sides state one.
 */
function sameIdentityDescriptor(left: Identity, right: Identity): boolean {
  return (
    left.generated === right.generated &&
    left.increment === right.increment &&
    left.minValue === right.minValue &&
    left.maxValue === right.maxValue &&
    left.start === right.start &&
    left.cache === right.cache &&
    left.cycle === right.cycle &&
    sameSequenceName(left.sequenceName, right.sequenceName)
  );
}

/** Whether two optional identity sequence names state the same name. */
function sameSequenceName(
  left: SequenceIdentity | undefined,
  right: SequenceIdentity | undefined,
): boolean {
  if (left === undefined || right === undefined) return true;
  return left.schema === right.schema && left.name === right.name;
}

/** One identity descriptor as one line, for a failure message. */
function describeIdentity(identity: Identity): string {
  const name =
    identity.sequenceName === undefined
      ? 'none'
      : `${identity.sequenceName.schema}.${identity.sequenceName.name}`;
  return (
    `${name} ${identity.generated} increment=${identity.increment} min=${identity.minValue}` +
    ` max=${identity.maxValue} start=${identity.start} cache=${identity.cache} cycle=${identity.cycle}`
  );
}

/** The base connection pointed at `database`, by replacing the URI's database name. */
function withDatabase(baseUrl: string, database: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

/** `CREATE DATABASE database`, through the base connection. */
async function createDatabase(baseUrl: string, database: string): Promise<void> {
  await psql(baseUrl, ['-c', `CREATE DATABASE ${database};`]);
}

/**
 * `DROP DATABASE … WITH (FORCE)`, through the base connection, best-effort: a database that
 * cannot be dropped must not mask the scene's own result. The names are derived from scene
 * names (`a-z`, digits, underscores) and this run's hex token, so interpolating them is safe.
 */
async function dropDatabase(baseUrl: string, database: string): Promise<void> {
  try {
    await psql(baseUrl, ['-c', `DROP DATABASE IF EXISTS ${database} WITH (FORCE);`]);
  } catch {
    // Cleanup only.
  }
}

/**
 * `pg_dump` with the corpus's `--schema-only --no-owner --no-privileges` flags by default, or a
 * scene's explicit `dumpArgs` when it needs owners and ACLs. Windows `pg_dump` writes stdout in
 * text mode like `psql`, so an embedded LF inside a comment literal arrives as CRLF; the
 * server-side value is unchanged, so normalize it back before the dump is imported.
 */
async function dump(url: string, args?: readonly string[]): Promise<string> {
  const flags = args ?? ['--schema-only', '--no-owner', '--no-privileges'];
  const prepared = prepareConnection(url, process.env);
  const text = await run('pg_dump', [...flags, '-d', prepared.connection], prepared.env);
  return text.replace(/\r\n/g, '\n');
}

/** Applies a SQL file, ON_ERROR_STOP=1; the file may legitimately be empty. */
function applyFile(url: string, path: string): Promise<string> {
  return psql(url, ['-f', path]);
}

/**
 * One scalar text value: `psql -tA` output, trimmed of its row terminator. Windows `psql`
 * writes stdout in text mode, so an embedded LF arrives as CRLF; the server-side value is
 * unchanged, so normalize it back before callers compare exact text.
 */
async function query(url: string, sql: string): Promise<string> {
  return (await psql(url, ['-tA', '-c', sql])).replace(/\r\n/g, '\n').trim();
}

/** `psql` with client-local settings off and error stops on. */
function psql(url: string, args: readonly string[]): Promise<string> {
  const prepared = prepareConnection(url, process.env);
  return run(
    'psql',
    ['-d', prepared.connection, '-X', '-v', 'ON_ERROR_STOP=1', ...args],
    prepared.env,
  );
}

/** Spawns a command and returns stdout, throwing with stderr and the exit code otherwise. */
async function run(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, [...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env,
    });
    return stdout;
  } catch (error) {
    const failure = error as { code?: number | string; stderr?: string; message?: string };
    throw new Error(
      `${command} failed (exit ${String(failure.code)}): ${failure.stderr ?? failure.message ?? ''}`,
      { cause: error },
    );
  }
}

/** A thrown value's message, stringified when it is not an `Error`. */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
