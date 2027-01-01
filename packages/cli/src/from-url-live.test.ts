import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { serializeModel } from '@schemamill/core';
import type { Model } from '@schemamill/core';
import { importDump, prepareConnection } from '@schemamill/postgres';

/**
 * The gated live-CLI scenes for `init [path] --from-url <uri>`: a scratch database is built from
 * an authored DDL literal or from the named `introspection-flags-constraints` fixture statements,
 * read by the built CLI, and the workspace it writes is checked against a *fresh* `pg_dump` of
 * the same scratch database imported back through `@schemamill/postgres`. Both sides are
 * server-derived: neither is an authored model, so server deparse/canonicalization drift cannot
 * be mistaken for a CLI defect. A pre/post dump compare falsifies the no-DB-writes contract.
 *
 * Gated exactly like `introspect-live.test.ts`: `SCHEMAMILL_TEST_PG_URL` unset skips with a
 * reason so the root `pnpm test` stays URL-free; a set-but-dead URL fails loudly at the
 * reachability probe, never a skip. `psql` and `pg_dump` come from PATH — CI puts the matching
 * PostgreSQL 13/18 client tools there. Every scratch database name carries this run's hex token
 * so two runs against one cluster cannot drop each other's databases. All helpers except the two
 * package imports are file-local (copied, not imported) so the CLI package keeps no dependency
 * on the postgres harness's scene module.
 */

const execFileAsync = promisify(execFile);

/** The built entry point, spawned exactly as the other CLI tests spawn it. */
const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));

/** The connection URI from the environment, or `undefined` when unset or empty. */
const pgUrl = process.env.SCHEMAMILL_TEST_PG_URL || undefined;

/** Eight hex characters, computed once per run, that suffix the scratch database name. */
const runToken = randomBytes(4).toString('hex');

/**
 * A small, self-contained, complete DDL literal for the clean-success case. No `matches-import`
 * live-scene has copyable complete DDL, so this is authored here rather than imported from
 * `live-scenes.ts` (which would widen that package's harness fence).
 */
const CLEAN_DDL = [
  'CREATE TABLE public.widgets (',
  '  id integer PRIMARY KEY,',
  '  name text NOT NULL',
  ');',
].join('\n');

/**
 * The `setupSql` of the named fixture `introspection-flags-constraints`: one check marked `NO
 * INHERIT`, one foreign key `MATCH FULL`, one unique constraint with an `INCLUDE` column list,
 * and a modeled exclusion constraint. Copied verbatim from `introspect-live.test.ts`, byte for
 * byte, so the flagged case is the same fixture pinned by that live test; the scene proves the
 * statements parse on both PG13 and PG18.
 */
const SETUP_SQL = [
  'CREATE TABLE public.flag_check (a integer);',
  'ALTER TABLE public.flag_check ADD CHECK (a > 0) NO INHERIT;',
  'CREATE TABLE public.flag_excl (id integer, during tsrange, EXCLUDE USING gist (during WITH &&));',
  'CREATE TABLE public.flag_parent (id integer PRIMARY KEY);',
  'CREATE TABLE public.flag_fk (parent_id integer REFERENCES public.flag_parent (id) MATCH FULL);',
  'CREATE TABLE public.flag_unique (a integer, b integer, UNIQUE (a) INCLUDE (b));',
].join('\n');

/**
 * The stderr the CLI prints for that fixture under `--verbose`: one `database:` counts line plus
 * the fixture's three pinned `introspection.expected` flags, in canonical table order. Catalog
 * findings carry no source position, so no `line:column` suffix appears. Flags are findings, not
 * errors, so the command still exits 0 — and the label must be `database`, never `source`.
 */
const EXPECTED_STDERR = [
  'database: 3 flagged',
  'database: [flag] dropped NO INHERIT on check constraint flag_check_a_check from public.flag_check',
  'database: [flag] dropped MATCH FULL on foreign key flag_fk_parent_id_fkey from public.flag_fk',
  'database: [flag] dropped INCLUDE on unique constraint flag_unique_a_b_key from public.flag_unique',
  '',
].join('\n');

interface CliResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | undefined;
}

test(
  'live PostgreSQL: init --from-url writes the clean DDL model and does not write the database',
  { skip: pgUrl === undefined ? 'SCHEMAMILL_TEST_PG_URL is not set' : false },
  async () => {
    if (pgUrl === undefined) return; // Unreachable: skipped when the URL is unset.
    const baseUrl = validateBaseUrl(pgUrl);
    await assertReachable(baseUrl);
    const database = `schemamill_cli_${runToken}`;
    const scratchUrl = withDatabase(baseUrl, database);
    const workDir = await mkdtemp(join(tmpdir(), 'schemamill-cli-from-url-'));
    try {
      await dropDatabase(baseUrl, database);
      await createDatabase(baseUrl, database);
      const setupPath = join(workDir, 'setup.sql');
      await writeFile(setupPath, `${CLEAN_DDL}\n`, 'utf8');
      await psql(scratchUrl, ['-f', setupPath]);

      const before = await dump(scratchUrl);
      const prepared = prepareConnection(scratchUrl, process.env);
      const result = await runCli('init', workDir, '--from-url', prepared.connection, {
        env: prepared.env,
      });
      const after = await dump(scratchUrl);

      assert.equal(after, before, 'the live command did not write to the database');
      assert.equal(result.code, 0, `CLI failed: ${result.stderr}`);
      assert.equal(result.stderr, '', 'a clean read has no diagnostics');
      assert.equal(
        normalizedRoot(result.stdout),
        resolve(workDir),
        'stdout names the workspace root',
      );
      assert.equal(result.stdout, `Initialized workspace at ${resolve(workDir)}\n`);

      const imported = await importDump(await dump(scratchUrl));
      assert.deepEqual(
        imported.diagnostics.filter((diagnostic) => diagnostic.kind === 'error'),
        [],
        'the fresh dump imports without errors',
      );
      // `serializeModel` omits undefined optionals on both sides, so these are the canonical
      // model bytes from two independent server reads: the live catalog and the fresh dump.
      const expected = serializeModel(imported.model);
      const written = await readFile(join(workDir, '.schemamill', 'model.json'), 'utf8');
      assert.equal(written, expected, 'the written model is the imported model, byte for byte');
      assert.deepEqual(
        JSON.parse(written) as Model,
        JSON.parse(expected) as Model,
        'the written model parses back to an equal model',
      );
    } finally {
      await dropDatabase(baseUrl, database);
      await rm(workDir, { recursive: true, force: true });
    }
  },
);

test(
  'live PostgreSQL: init --from-url --verbose flags the introspection-flags-constraints fixture',
  { skip: pgUrl === undefined ? 'SCHEMAMILL_TEST_PG_URL is not set' : false },
  async () => {
    if (pgUrl === undefined) return; // Unreachable: skipped when the URL is unset.
    const baseUrl = validateBaseUrl(pgUrl);
    await assertReachable(baseUrl);
    const database = `schemamill_cli_${runToken}`;
    const scratchUrl = withDatabase(baseUrl, database);
    const workDir = await mkdtemp(join(tmpdir(), 'schemamill-cli-from-url-'));
    try {
      await dropDatabase(baseUrl, database);
      await createDatabase(baseUrl, database);
      const setupPath = join(workDir, 'setup.sql');
      await writeFile(setupPath, `${SETUP_SQL}\n`, 'utf8');
      await psql(scratchUrl, ['-f', setupPath]);

      const prepared = prepareConnection(scratchUrl, process.env);
      const result = await runCli('init', workDir, '--from-url', prepared.connection, '--verbose', {
        env: prepared.env,
      });

      assert.equal(result.code, 0, `flags are findings, not errors: ${result.stderr}`);
      assert.equal(
        result.stderr,
        EXPECTED_STDERR,
        'three database flags, in canonical table order',
      );
      assert.equal(
        normalizedRoot(result.stdout),
        resolve(workDir),
        'stdout names the workspace root',
      );
      assert.equal(result.stdout, `Initialized workspace at ${resolve(workDir)}\n`);

      const imported = await importDump(await dump(scratchUrl));
      assert.deepEqual(
        imported.diagnostics.filter((diagnostic) => diagnostic.kind === 'error'),
        [],
        'the fresh dump imports without errors',
      );
      const expected = serializeModel(imported.model);
      const written = await readFile(join(workDir, '.schemamill', 'model.json'), 'utf8');
      assert.equal(written, expected, 'the written model is the imported model, byte for byte');
      assert.deepEqual(
        JSON.parse(written) as Model,
        JSON.parse(expected) as Model,
        'the written model parses back to an equal model',
      );
    } finally {
      await dropDatabase(baseUrl, database);
      await rm(workDir, { recursive: true, force: true });
    }
  },
);

test('offline: dump normalization strips fresh restrict nonces but keeps real content differences', () => {
  const wrapped = (token: string, body: string): string =>
    `\\restrict ${token}\n${body}\\unrestrict ${token}\n`;
  const body = 'CREATE TABLE public.widgets (\n    id integer NOT NULL\n);\n';
  const changed = 'CREATE TABLE public.widgets (\n    id bigint NOT NULL\n);\n';

  assert.equal(
    normalizeDump(wrapped('AAAAAAAAAAAAAAAA', body)),
    normalizeDump(wrapped('BBBBBBBBBBBBBBBB', body)),
    'a fresh sandbox token is not a database write',
  );
  assert.notEqual(
    normalizeDump(wrapped('AAAAAAAAAAAAAAAA', body)),
    normalizeDump(wrapped('AAAAAAAAAAAAAAAA', changed)),
    'a real content difference is still detected',
  );
});

/** The root from a success line, with line endings normalized, for a platform-stable compare. */
function normalizedRoot(stdout: string): string {
  const prefix = 'Initialized workspace at ';
  assert.ok(stdout.startsWith(prefix), `unexpected stdout: ${stdout}`);
  return stdout.slice(prefix.length).replace(/\r\n/g, '\n').trimEnd();
}

interface RunOptions {
  /** The complete child environment, so the prepared `PGPASSWORD` reaches the CLI child. */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Spawns the built CLI with no inherited cwd tricks; the positional connection string is
 * authoritative and a trailing options object sets the child environment.
 */
async function runCli(...args: readonly (string | RunOptions)[]): Promise<CliResult> {
  const last = args.at(-1);
  const options: RunOptions = typeof last === 'object' ? last : {};
  const argv = (typeof last === 'object' ? args.slice(0, -1) : args) as readonly string[];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...argv], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: options.env,
    });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number };
    return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: failure.code };
  }
}

/** The base URI, checked to be a `postgresql:`/`postgres:` URI that names a database. */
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

/** Proves the server answers before the scratch database is touched; a dead URL fails loudly. */
async function assertReachable(baseUrl: string): Promise<void> {
  try {
    await psql(baseUrl, ['-tA', '-c', 'select 1']);
  } catch (error) {
    throw new Error(
      `SCHEMAMILL_TEST_PG_URL is set but PostgreSQL is unreachable: ${reason(error)}`,
      { cause: error },
    );
  }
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

/** `DROP DATABASE … WITH (FORCE)`, best-effort: a failed cleanup must not mask the test result. */
async function dropDatabase(baseUrl: string, database: string): Promise<void> {
  try {
    await psql(baseUrl, ['-c', `DROP DATABASE IF EXISTS ${database} WITH (FORCE);`]);
  } catch {
    // Cleanup only.
  }
}

/**
 * Normalizes a raw dump before comparison: CRLF to LF, then drop the `\restrict`/`\unrestrict`
 * meta-command pair. `pg_dump` 13/18 wraps every dump with that pair, and its psql sandbox token
 * is freshly random per invocation, so two dumps of an unchanged database are not byte-equal
 * until those two lines are stripped.
 */
function normalizeDump(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/^\\(?:un)?restrict [A-Za-z0-9_-]+\n/gm, '');
}

/** `pg_dump --schema-only --no-owner --no-privileges`, with sandbox nonces and CRLF normalized. */
async function dump(url: string): Promise<string> {
  const prepared = prepareConnection(url, process.env);
  const text = await run(
    'pg_dump',
    ['--schema-only', '--no-owner', '--no-privileges', '-d', prepared.connection],
    prepared.env,
  );
  return normalizeDump(text);
}

/** `psql` with client-local settings off and error stops on. */
function psql(url: string, args: readonly string[]): Promise<string> {
  const prepared = prepareConnection(url, process.env);
  return run(
    'psql',
    ['-d', prepared.connection, '-X', '-q', '-w', '-tA', '-v', 'ON_ERROR_STOP=1', ...args],
    prepared.env,
  );
}

/** Spawns a client command and returns stdout, throwing with stderr and the exit code otherwise. */
async function run(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, {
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
