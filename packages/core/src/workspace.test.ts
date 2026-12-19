import assert from 'node:assert/strict';
import { accessSync, constants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  effectiveSequence,
  initWorkspace,
  resolveWorkspace,
  writeWorkspaceModel,
  WORKSPACE_DIR_NAME,
  WORKSPACE_MODEL_FILE_NAME,
} from './index.ts';
import type { Model, Table, WorkspaceDiagnostic } from './index.ts';
import { serializeModel, writerFs, type WriterFileHandle } from './workspace.ts';

/**
 * D5 pins the seam as private: `WriterFileHandle` stays exported from `./workspace.ts` for the
 * tests below, but must never reach the package barrel's type surface. The import below fails
 * while the barrel keeps the type out, so the `@ts-expect-error` is consumed; re-exporting the
 * type makes it succeed, leaving the directive unused and failing `pnpm typecheck`. The alias is
 * exported so `noUnusedLocals` cannot silently consume the directive instead.
 */
// @ts-expect-error WriterFileHandle must stay off the public index.ts type surface (D5).
import type { WriterFileHandle as BarrelSeamLeak } from './index.ts';
export type BarrelMustNotExportWriterFileHandle = BarrelSeamLeak;

/**
 * Tests for the workspace container: the `.schemamill/model.json` layout, resolution's walk
 * and marker-state table, init's refusals and the canonical model bytes it writes, the
 * serializer's byte-level determinism, and the public writer's atomic replacement, repair,
 * and failure cleanup. Layout paths and bytes are pinned literally beside the exported
 * constants so a renamed marker cannot pass silently.
 */

/** The empty model's exact file bytes: two-space JSON and a trailing newline. */
const EMPTY_MODEL_BYTES =
  '{\n  "tables": [],\n  "sequences": [],\n  "views": [],\n  "extensions": []\n}\n';

/** A fresh temp directory removed when the test ends. */
async function fixtureDir(context: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'schemamill-workspace-'));
  context.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** The canonical model path under `root`, pinned literally to catch layout drift. */
function modelPath(root: string): string {
  return join(root, '.schemamill', 'model.json');
}

/** Hand-crafts a workspace model under `root`. */
async function writeWorkspace(root: string, text: string): Promise<void> {
  const marker = join(root, '.schemamill');
  await mkdir(marker, { recursive: true });
  await writeFile(join(marker, 'model.json'), text, 'utf8');
}

/** Whether the current process can read `path`; a mode-000 entry stays readable for root. */
function canRead(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether the current process can write `path`; a mode-0500 directory stays writable for root. */
function canWrite(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Asserts a resolution succeeded and returns it. */
async function resolveOk(
  startPath: string,
): Promise<{ readonly root: string; readonly model: Model }> {
  const result = await resolveWorkspace(startPath);
  if (!result.ok) assert.fail(`expected resolution to succeed: ${result.diagnostic.message}`);
  return result;
}

/** Asserts a resolution failed and returns its diagnostic. */
async function resolveFail(startPath: string): Promise<WorkspaceDiagnostic> {
  const result = await resolveWorkspace(startPath);
  if (result.ok) assert.fail(`expected resolution to fail; got the workspace at ${result.root}`);
  return result.diagnostic;
}

/** Asserts an init succeeded and returns the root. */
async function initOk(target: string): Promise<string> {
  const result = await initWorkspace(target);
  if (!result.ok) assert.fail(`expected init to succeed: ${result.diagnostic.message}`);
  return result.root;
}

/** Asserts an init failed and returns its diagnostic. */
async function initFail(target: string): Promise<WorkspaceDiagnostic> {
  const result = await initWorkspace(target);
  if (result.ok) assert.fail(`expected init to fail; got the workspace at ${result.root}`);
  return result.diagnostic;
}

/** Asserts an init of `model` succeeded and returns the root. */
async function initWithModel(target: string, model: Model): Promise<string> {
  const result = await initWorkspace(target, model);
  if (!result.ok) assert.fail(`expected init to succeed: ${result.diagnostic.message}`);
  return result.root;
}

/** Asserts a write succeeded and returns the resolved root. */
async function writeOk(startPath: string, model: Model): Promise<string> {
  const result = await writeWorkspaceModel(startPath, model);
  if (!result.ok) assert.fail(`expected the write to succeed: ${result.diagnostic.message}`);
  return result.root;
}

/** Asserts a write failed and returns its diagnostic. */
async function writeFail(startPath: string, model: Model): Promise<WorkspaceDiagnostic> {
  const result = await writeWorkspaceModel(startPath, model);
  if (result.ok)
    assert.fail(`expected the write to fail; it wrote the workspace at ${result.root}`);
  return result.diagnostic;
}

/** The `.tmp` entries a directory holds, to pin that no temp file is left behind. */
async function tempEntries(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.endsWith('.tmp'));
}

/** Backdates a path on both timestamps, to put a temp on either side of the reaping cutoff. */
async function backdate(path: string, hoursAgo: number): Promise<void> {
  const when = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);
  await utimes(path, when, when);
}

/** Temporarily replaces writerFs methods, restoring the originals when the test ends. */
function patchWriterFs(t: TestContext, patch: Partial<typeof writerFs>): void {
  const original = { ...writerFs };
  Object.assign(writerFs, patch);
  t.after(() => {
    Object.assign(writerFs, original);
  });
}

/** A real handle wrapped to record labelled calls before delegating each operation. */
function observedHandle(handle: WriterFileHandle, tag: string, calls: string[]): WriterFileHandle {
  return {
    async write(data: string): Promise<void> {
      calls.push(`write:${tag}`);
      await handle.write(data);
    },
    async chmod(mode: number): Promise<void> {
      calls.push(`chmod:${tag}:${mode.toString(8)}`);
      await handle.chmod(mode);
    },
    async sync(): Promise<void> {
      calls.push(`sync:${tag}`);
      await handle.sync();
    },
    async close(): Promise<void> {
      calls.push(`close:${tag}`);
      await handle.close();
    },
  };
}

/** An error carrying an errno code, for fault injection through the seam. */
function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** Injects an errno failure at one ancestor marker through the writer seam. */
function patchAncestorStat(t: TestContext, marker: string, code: string, text: string): void {
  const original = writerFs.stat;
  patchWriterFs(t, {
    stat: async (path) => {
      if (path === marker) throw codedError(code, text);
      return await original(path);
    },
  });
}

/** Pins an init refusal under an injected ancestor-marker errno, with no workspace created. */
async function assertAncestorRefusal(t: TestContext, errno: 'EACCES' | 'EPERM'): Promise<void> {
  const dir = await fixtureDir(t);
  const ancestorMarker = join(dir, WORKSPACE_DIR_NAME);
  await mkdir(ancestorMarker);
  const target = join(dir, 'workspace');
  await mkdir(target);
  const text = `simulated ${errno} on ancestor marker`;
  patchAncestorStat(t, ancestorMarker, errno, text);

  const diagnostic = await initFail(target);

  assert.equal(diagnostic.code, 'workspace-ancestor-inaccessible');
  assert.equal(diagnostic.message, `cannot access ${ancestorMarker}: ${text}`);
  await assert.rejects(stat(join(target, WORKSPACE_DIR_NAME)), { code: 'ENOENT' });
  await assert.rejects(stat(modelPath(target)), { code: 'ENOENT' });
}

/** The minimal valid table payload; `overrides` replace its fields. */
function tablePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'public',
    name: 't',
    columns: [],
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    indexes: [],
    ...overrides,
  };
}

/** The minimal valid sequence payload; `overrides` replace its fields. */
function sequencePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'public',
    name: 's',
    dataType: 'bigint',
    increment: '1',
    minValue: '1',
    maxValue: '9223372036854775807',
    start: '1',
    cache: '1',
    cycle: false,
    ...overrides,
  };
}

/** The minimal valid view payload; `overrides` replace its fields. */
function viewPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'public',
    name: 'v',
    materialized: false,
    definition: 'SELECT 1',
    ...overrides,
  };
}

/** The minimal valid extension payload; `overrides` replace its fields. */
function extensionPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'public',
    name: 'hstore',
    ...overrides,
  };
}

/** A column carrying an identity whose `overrides` replace the descriptor's fields. */
function columnWithIdentity(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'id',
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
      ...overrides,
    },
  };
}

/** Writes a hand-written model payload into a fresh root and returns its diagnostic. */
async function resolvePayload(
  context: TestContext,
  payload: unknown,
): Promise<WorkspaceDiagnostic> {
  const dir = await fixtureDir(context);
  await writeWorkspace(dir, JSON.stringify(payload));
  return resolveFail(dir);
}

/** Writes an otherwise valid model payload into a fresh root and returns the model it reads as. */
async function resolvePayloadOk(context: TestContext, payload: unknown): Promise<Model> {
  const dir = await fixtureDir(context);
  await writeWorkspace(dir, JSON.stringify(payload));
  const resolved = await resolveOk(dir);
  return resolved.model;
}

/** A minimal canonical table with the given identity. */
function minimalTable(schema: string, name: string): Table {
  return {
    schema,
    name,
    columns: [],
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    indexes: [],
    policies: [],
  };
}

test('the workspace layout constants pin the documented names', () => {
  assert.equal(WORKSPACE_DIR_NAME, '.schemamill');
  assert.equal(WORKSPACE_MODEL_FILE_NAME, 'model.json');
});

test('resolveWorkspace reports workspace-not-found naming the start path', async (t) => {
  const dir = await fixtureDir(t);
  const start = join(dir, 'deep', 'inside');

  const diagnostic = await resolveFail(start);

  assert.equal(diagnostic.code, 'workspace-not-found');
  assert.equal(diagnostic.message, `no workspace found from ${start}`);
});

test('resolveWorkspace reports a marker that is not a directory', async (t) => {
  const dir = await fixtureDir(t);
  const marker = join(dir, '.schemamill');
  await writeFile(marker, 'not a directory', 'utf8');

  const diagnostic = await resolveFail(dir);

  assert.equal(diagnostic.code, 'workspace-marker-invalid');
  assert.equal(diagnostic.message, `${marker} is not a directory`);
});

test('resolveWorkspace accepts a symlinked marker and reports the lexical root', async (t) => {
  const dir = await fixtureDir(t);
  const realDir = join(dir, 'real');
  await initWithModel(realDir, POPULATED_MODEL);
  try {
    await symlink(join(realDir, WORKSPACE_DIR_NAME), join(dir, WORKSPACE_DIR_NAME), 'dir');
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
    if (code === 'ENOSYS' || code === 'EPERM' || code === 'EACCES' || code === 'EXDEV') {
      t.skip('symlinks are unsupported here');
      return;
    }
    throw error;
  }

  const result = await resolveWorkspace(dir);

  assert.equal(result.ok, true);
  assert.equal(result.root, dir);
  assert.deepStrictEqual(result.model, POPULATED_MODEL);
});

test('resolveWorkspace reports an unreadable marker with the path and the reason', async (t) => {
  const dir = await fixtureDir(t);
  const marker = join(dir, '.schemamill');
  await mkdir(marker);
  await chmod(dir, 0o000);
  try {
    if (canRead(marker)) {
      t.skip('a mode-000 directory is still readable (running as root)');
      return;
    }

    const diagnostic = await resolveFail(dir);

    assert.equal(diagnostic.code, 'workspace-inaccessible');
    assert.ok(diagnostic.message.startsWith(`cannot access ${marker}: `));
  } finally {
    await chmod(dir, 0o700);
  }
});

test('resolveWorkspace reports a marker without a model file', async (t) => {
  const dir = await fixtureDir(t);
  await mkdir(join(dir, '.schemamill'));

  const diagnostic = await resolveFail(dir);

  assert.equal(diagnostic.code, 'workspace-model-missing');
  assert.equal(diagnostic.message, `no model file at ${modelPath(dir)}`);
});

/**
 * D4 lexical-resolution guards: GREEN-from-start checks of shipped `path.resolve`/`join`/`dirname`
 * semantics, not mutation kills. They run on the Linux CI runners; a backslash is a literal
 * filename character there, so mixed separators are deliberately not used as Windows evidence.
 * Drive letters, UNC starts, case-insensitive matching, trailing dots/spaces and reserved names
 * stay open — none is changed or claimed here.
 */
test('resolveWorkspace resolves a relative start to the same root as its absolute form', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, {
    tables: [minimalTable('public', 'relative')],
    sequences: [],
    views: [],
    extensions: [],
  });
  const relativeStart = relative(process.cwd(), dir);

  const fromRelative = await resolveOk(relativeStart);
  const fromAbsolute = await resolveOk(dir);

  assert.equal(fromRelative.root, dir);
  assert.equal(fromRelative.root, fromAbsolute.root);
  assert.deepStrictEqual(fromRelative.model, fromAbsolute.model);
});

test('resolveWorkspace resolves a nested start path to the nearest workspace root', async (t) => {
  const dir = await fixtureDir(t);
  const inner = join(dir, 'inner');
  const nested = join(inner, 'a', 'b', 'c');
  await mkdir(nested, { recursive: true });
  const innerModel: Model = {
    tables: [minimalTable('public', 'inner')],
    sequences: [],
    views: [],
    extensions: [],
  };
  await writeWorkspace(dir, EMPTY_MODEL_BYTES);
  await writeWorkspace(inner, serializeModel(innerModel));

  const resolved = await resolveOk(nested);

  assert.equal(resolved.root, inner);
  assert.deepStrictEqual(resolved.model, innerModel);
});

test('resolveWorkspace resolves a start path with a trailing separator to the same root', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, {
    tables: [minimalTable('public', 'trailing')],
    sequences: [],
    views: [],
    extensions: [],
  });

  const fromTrailingSeparator = await resolveOk(`${dir}${sep}`);
  const fromPlainPath = await resolveOk(dir);

  assert.equal(fromTrailingSeparator.root, fromPlainPath.root);
  assert.equal(fromTrailingSeparator.root, dir);
  assert.deepStrictEqual(fromTrailingSeparator.model, fromPlainPath.model);
});

test('resolveWorkspace reports an unreadable model file with the path and the reason', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, '{"tables":[],"sequences":[]}');
  const path = modelPath(dir);
  await chmod(path, 0o000);

  if (canRead(path)) {
    t.skip('a mode-000 file is still readable (running as root)');
    return;
  }

  const diagnostic = await resolveFail(dir);

  assert.equal(diagnostic.code, 'workspace-model-unreadable');
  assert.ok(diagnostic.message.startsWith(`cannot read ${path}: `));
});

test('resolveWorkspace reports invalid JSON with the path, never the V8 text', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, '{"tables": ');

  const diagnostic = await resolveFail(dir);

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.ok(diagnostic.message.startsWith(`cannot parse ${modelPath(dir)}: `));
});

/** Every reader shape failure: the payload, and the stable message prefix it must produce. */
const SHAPE_FAILURES: ReadonlyArray<readonly [string, unknown, string]> = [
  [
    'an unknown model key',
    { tables: [], sequences: [], version: 1 },
    'invalid model: unknown field version',
  ],
  [
    'a model whose tables field is not an array',
    { tables: {}, sequences: [] },
    'invalid model: tables is not an array',
  ],
  [
    'an unknown table key',
    { tables: [tablePayload({ bogus: true })], sequences: [] },
    'invalid model: unknown field tables[0].bogus',
  ],
  [
    'an unknown column key',
    {
      tables: [tablePayload({ columns: [{ name: 'c', type: 'text', notNull: false, bogus: 1 }] })],
      sequences: [],
    },
    'invalid model: unknown field tables[0].columns[0].bogus',
  ],
  [
    'a table that is not an object',
    { tables: [1], sequences: [] },
    'invalid model: tables[0] is not an object',
  ],
  [
    'a table whose columns field is not an array',
    { tables: [tablePayload({ columns: 'x' })], sequences: [] },
    'invalid model: tables[0].columns is not an array',
  ],
  [
    'a column type that is not a string',
    {
      tables: [tablePayload({ columns: [{ name: 'c', type: 1, notNull: false }] })],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].type is not a string',
  ],
  [
    'a referential action outside the union',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
              onDelete: 'NO ACTION',
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].onDelete',
  ],
  [
    'a sequence data type outside the union',
    { tables: [], sequences: [sequencePayload({ dataType: 'numeric' })] },
    'invalid model: sequences[0].dataType',
  ],
  [
    'a leading-zero integer string',
    {
      tables: [tablePayload({ columns: [columnWithIdentity({ increment: '01' })] })],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].identity.increment',
  ],
  [
    'a negative-zero integer string',
    { tables: [], sequences: [sequencePayload({ increment: '-0' })] },
    'invalid model: sequences[0].increment',
  ],
  [
    'a nonpositive cache',
    { tables: [], sequences: [sequencePayload({ cache: '0' })] },
    'invalid model: sequences[0].cache',
  ],
  [
    'an identity generation outside the union',
    {
      tables: [tablePayload({ columns: [columnWithIdentity({ generated: 'sometimes' })] })],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].identity.generated',
  ],
  [
    'a foreign key enforcement outside the union',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
              enforcement: 'maybe',
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].enforcement',
  ],
  [
    'a check constraint enforcement outside the union',
    {
      tables: [
        tablePayload({ checkConstraints: [{ expression: 'a > 0', enforcement: 'always' }] }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].checkConstraints[0].enforcement',
  ],
  [
    'a not-null name on a nullable column',
    {
      tables: [
        tablePayload({
          columns: [{ name: 'c', type: 'text', notNull: false, notNullName: 'c_nn' }],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].notNullName',
  ],
  [
    'a not-null name that is not a string',
    {
      tables: [
        tablePayload({ columns: [{ name: 'c', type: 'text', notNull: true, notNullName: 1 }] }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].notNullName',
  ],
  [
    'a deferrability flag that is not a boolean',
    {
      tables: [tablePayload({ primaryKey: { columns: ['id'], deferrable: 'yes' } })],
      sequences: [],
    },
    'invalid model: tables[0].primaryKey.deferrable',
  ],
  [
    'an initiallyDeferred flag that is not a boolean',
    {
      tables: [tablePayload({ uniqueConstraints: [{ columns: ['a'], initiallyDeferred: 1 }] })],
      sequences: [],
    },
    'invalid model: tables[0].uniqueConstraints[0].initiallyDeferred',
  ],
  [
    'a foreign-key deferrability flag that is not a boolean',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
              deferrable: 'yes',
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].deferrable',
  ],
  [
    'a foreign-key initiallyDeferred flag that is not a boolean',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
              initiallyDeferred: 1,
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].initiallyDeferred',
  ],
  [
    'a column storage method outside the union',
    {
      tables: [
        tablePayload({
          columns: [{ name: 'c', type: 'text', notNull: false, storage: 'packed' }],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].storage',
  ],
  [
    'a column compression method outside the union',
    {
      tables: [
        tablePayload({
          columns: [{ name: 'c', type: 'text', notNull: false, compression: 'zstd' }],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].compression',
  ],
  [
    'an empty collation',
    {
      tables: [
        tablePayload({
          columns: [{ name: 'c', type: 'text', notNull: false, collation: '' }],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].collation',
  ],
  [
    'a table persistence outside the union',
    { tables: [tablePayload({ persistence: 'temporary' })], sequences: [] },
    'invalid model: tables[0].persistence',
  ],
  [
    'a column name that is not a string',
    {
      tables: [tablePayload({ columns: [{ name: 1, type: 'text', notNull: false }] })],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].name is not a string',
  ],
  [
    'a column notNull flag that is not a boolean',
    {
      tables: [tablePayload({ columns: [{ name: 'c', type: 'text', notNull: 1 }] })],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].notNull is not a boolean',
  ],
  [
    'a column default that is not a string',
    {
      tables: [
        tablePayload({ columns: [{ name: 'c', type: 'text', notNull: false, default: 1 }] }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].columns[0].default is not a string',
  ],
  [
    'a primary-key name that is not a string',
    { tables: [tablePayload({ primaryKey: { name: 1, columns: ['id'] } })], sequences: [] },
    'invalid model: tables[0].primaryKey.name is not a string',
  ],
  [
    'a primary-key columns field that is not an array',
    { tables: [tablePayload({ primaryKey: { columns: 'x' } })], sequences: [] },
    'invalid model: tables[0].primaryKey.columns is not an array',
  ],
  [
    'a check-constraint name that is not a string',
    {
      tables: [tablePayload({ checkConstraints: [{ name: 1, expression: 'a > 0' }] })],
      sequences: [],
    },
    'invalid model: tables[0].checkConstraints[0].name is not a string',
  ],
  [
    'a check-constraint expression that is not a string',
    { tables: [tablePayload({ checkConstraints: [{ expression: 1 }] })], sequences: [] },
    'invalid model: tables[0].checkConstraints[0].expression is not a string',
  ],
  [
    'a foreign-key name that is not a string',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              name: 1,
              columns: ['org_id'],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].name is not a string',
  ],
  [
    'a foreign-key columns field that is not an array',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: 'x',
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].columns is not an array',
  ],
  [
    'a foreign-key referencedTable that is not an object',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedTable: 1,
              referencedColumns: ['id'],
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].referencedTable is not an object',
  ],
  [
    'a foreign-key referencedColumns field that is not an array',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: 'x',
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].referencedColumns is not an array',
  ],
  [
    'a foreign-key onUpdate outside the union',
    {
      tables: [
        tablePayload({
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
              onUpdate: 'NO ACTION',
            },
          ],
        }),
      ],
      sequences: [],
    },
    'invalid model: tables[0].foreignKeys[0].onUpdate is not a valid referential action',
  ],
  [
    'a model whose views field is null',
    { tables: [], sequences: [], views: null },
    'invalid model: views is not an array',
  ],
  [
    'a model whose views field is not an array',
    { tables: [], sequences: [], views: {} },
    'invalid model: views is not an array',
  ],
  [
    'an unknown view key',
    { tables: [], sequences: [], views: [viewPayload({ bogus: true })] },
    'invalid model: unknown field views[0].bogus',
  ],
  [
    'a view whose columns field is not an array',
    { tables: [], sequences: [], views: [viewPayload({ columns: 'a integer' })] },
    'invalid model: views[0].columns is not an array',
  ],
  [
    'a view whose output column is not an object',
    { tables: [], sequences: [], views: [viewPayload({ columns: ['a'] })] },
    'invalid model: views[0].columns[0] is not an object',
  ],
  [
    'a view whose output column name is empty',
    {
      tables: [],
      sequences: [],
      views: [viewPayload({ columns: [{ name: '', type: 'integer' }] })],
    },
    'invalid model: views[0].columns[0].name is not a non-empty string',
  ],
  [
    'a view whose output column type is not a string',
    { tables: [], sequences: [], views: [viewPayload({ columns: [{ name: 'a', type: 1 }] })] },
    'invalid model: views[0].columns[0].type is not a string',
  ],
  [
    'a view whose materialized flag is not a boolean',
    { tables: [], sequences: [], views: [viewPayload({ materialized: 'yes' })] },
    'invalid model: views[0].materialized is not a boolean',
  ],
  [
    'a view whose definition is not a string',
    { tables: [], sequences: [], views: [viewPayload({ definition: 1 })] },
    'invalid model: views[0].definition is not a string',
  ],
  [
    'a view whose schema is not a string',
    { tables: [], sequences: [], views: [viewPayload({ schema: 1 })] },
    'invalid model: views[0].schema is not a string',
  ],
  [
    'a view whose name is not a string',
    { tables: [], sequences: [], views: [viewPayload({ name: 1 })] },
    'invalid model: views[0].name is not a string',
  ],
  [
    'a view check option outside the union',
    { tables: [], sequences: [], views: [viewPayload({ checkOption: 'strict' })] },
    'invalid model: views[0].checkOption is not a valid view check option',
  ],
  [
    'a check option on a materialized view',
    {
      tables: [],
      sequences: [],
      views: [viewPayload({ materialized: true, checkOption: 'local' })],
    },
    'invalid model: views[0].checkOption is not valid on a materialized view',
  ],
];

for (const [name, payload, prefix] of SHAPE_FAILURES) {
  test(`resolveWorkspace fails closed on ${name}`, async (t) => {
    const diagnostic = await resolvePayload(t, payload);

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.ok(
      diagnostic.message.startsWith(prefix),
      `expected ${JSON.stringify(diagnostic.message)} to start with ${JSON.stringify(prefix)}`,
    );
  });
}

test('resolveWorkspace names the constraint enforcement union in the failure', async (t) => {
  const diagnostic = await resolvePayload(t, {
    tables: [
      tablePayload({
        foreignKeys: [
          {
            columns: ['org_id'],
            referencedTable: { schema: 'public', name: 'orgs' },
            referencedColumns: ['id'],
            enforcement: 'maybe',
          },
        ],
      }),
    ],
    sequences: [],
  });

  assert.equal(
    diagnostic.message,
    'invalid model: tables[0].foreignKeys[0].enforcement is not a valid constraint enforcement',
  );
});

test('resolveWorkspace names the column attribute and persistence failures in full', async (t) => {
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    [
      {
        tables: [
          tablePayload({
            columns: [{ name: 'c', type: 'text', notNull: false, storage: 'packed' }],
          }),
        ],
        sequences: [],
      },
      'invalid model: tables[0].columns[0].storage is not a valid column storage',
    ],
    [
      {
        tables: [
          tablePayload({
            columns: [{ name: 'c', type: 'text', notNull: false, compression: 'zstd' }],
          }),
        ],
        sequences: [],
      },
      'invalid model: tables[0].columns[0].compression is not a valid column compression',
    ],
    [
      {
        tables: [
          tablePayload({
            columns: [{ name: 'c', type: 'text', notNull: false, collation: '' }],
          }),
        ],
        sequences: [],
      },
      'invalid model: tables[0].columns[0].collation is not a non-empty string',
    ],
    [
      { tables: [tablePayload({ persistence: 'temporary' })], sequences: [] },
      'invalid model: tables[0].persistence is not a valid table persistence',
    ],
  ];

  for (const [payload, message] of cases) {
    const diagnostic = await resolvePayload(t, payload);
    assert.equal(diagnostic.message, message);
  }
});

/** One identifier rejection: an otherwise valid payload with exactly one empty identifier. */
interface EmptyIdentifier {
  readonly payload: unknown;
  /** The only slot the payload corrupts, and the path the diagnostic must name. */
  readonly path: string;
}

/** Asserts each row fails with the exact non-empty-string message naming its path. */
async function assertEmptyIdentifiers(
  context: TestContext,
  rows: readonly EmptyIdentifier[],
): Promise<void> {
  for (const { payload, path } of rows) {
    const diagnostic = await resolvePayload(context, payload);

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, `invalid model: ${path} is not a non-empty string`);
  }
}

test('resolveWorkspace rejects an empty table identifier at every slot', async (t) => {
  await assertEmptyIdentifiers(t, [
    {
      payload: { tables: [tablePayload({ schema: '' })], sequences: [] },
      path: 'tables[0].schema',
    },
    { payload: { tables: [tablePayload({ name: '' })], sequences: [] }, path: 'tables[0].name' },
  ]);

  const control = await resolvePayloadOk(t, { tables: [tablePayload()], sequences: [] });
  assert.deepStrictEqual(control, {
    tables: [minimalTable('public', 't')],
    sequences: [],
    views: [],
    extensions: [],
  });
});

test('resolveWorkspace rejects an empty column identifier at every slot', async (t) => {
  await assertEmptyIdentifiers(t, [
    {
      payload: {
        tables: [tablePayload({ columns: [{ name: '', type: 'text', notNull: false }] })],
        sequences: [],
      },
      path: 'tables[0].columns[0].name',
    },
    {
      payload: {
        tables: [
          tablePayload({ columns: [{ name: 'c', type: 'text', notNull: true, notNullName: '' }] }),
        ],
        sequences: [],
      },
      path: 'tables[0].columns[0].notNullName',
    },
  ]);

  const control = await resolvePayloadOk(t, {
    tables: [tablePayload({ columns: [{ name: 'c', type: 'text', notNull: true }] })],
    sequences: [],
  });
  assert.deepStrictEqual(control.tables[0]!.columns, [{ name: 'c', type: 'text', notNull: true }]);
  assert.equal('notNullName' in control.tables[0]!.columns[0]!, false);
});

test('resolveWorkspace rejects an empty index identifier at every slot', async (t) => {
  await assertEmptyIdentifiers(t, [
    {
      payload: {
        tables: [tablePayload({ indexes: [{ name: '', unique: false, columns: ['a'] }] })],
        sequences: [],
      },
      path: 'tables[0].indexes[0].name',
    },
    {
      payload: {
        tables: [tablePayload({ indexes: [{ unique: false, columns: [''] }] })],
        sequences: [],
      },
      path: 'tables[0].indexes[0].columns[0]',
    },
  ]);

  const control = await resolvePayloadOk(t, {
    tables: [tablePayload({ indexes: [{ unique: false, columns: ['a'] }] })],
    sequences: [],
  });
  assert.deepStrictEqual(control.tables[0]!.indexes, [{ unique: false, columns: ['a'] }]);
});

test('resolveWorkspace rejects an empty constraint identifier at every slot', async (t) => {
  const foreignKey = {
    columns: ['org_id'],
    referencedTable: { schema: 'public', name: 'orgs' },
    referencedColumns: ['id'],
  };

  await assertEmptyIdentifiers(t, [
    {
      payload: {
        tables: [tablePayload({ primaryKey: { name: '', columns: ['id'] } })],
        sequences: [],
      },
      path: 'tables[0].primaryKey.name',
    },
    {
      payload: { tables: [tablePayload({ primaryKey: { columns: [''] } })], sequences: [] },
      path: 'tables[0].primaryKey.columns[0]',
    },
    {
      payload: {
        tables: [tablePayload({ uniqueConstraints: [{ name: '', columns: ['a'] }] })],
        sequences: [],
      },
      path: 'tables[0].uniqueConstraints[0].name',
    },
    {
      payload: {
        tables: [tablePayload({ uniqueConstraints: [{ columns: [''] }] })],
        sequences: [],
      },
      path: 'tables[0].uniqueConstraints[0].columns[0]',
    },
    {
      payload: {
        tables: [tablePayload({ checkConstraints: [{ name: '', expression: 'a > 0' }] })],
        sequences: [],
      },
      path: 'tables[0].checkConstraints[0].name',
    },
    {
      payload: {
        tables: [tablePayload({ foreignKeys: [{ ...foreignKey, name: '' }] })],
        sequences: [],
      },
      path: 'tables[0].foreignKeys[0].name',
    },
    {
      payload: {
        tables: [tablePayload({ foreignKeys: [{ ...foreignKey, columns: [''] }] })],
        sequences: [],
      },
      path: 'tables[0].foreignKeys[0].columns[0]',
    },
    {
      payload: {
        tables: [
          tablePayload({
            foreignKeys: [{ ...foreignKey, referencedTable: { schema: '', name: 'orgs' } }],
          }),
        ],
        sequences: [],
      },
      path: 'tables[0].foreignKeys[0].referencedTable.schema',
    },
    {
      payload: {
        tables: [
          tablePayload({
            foreignKeys: [{ ...foreignKey, referencedTable: { schema: 'public', name: '' } }],
          }),
        ],
        sequences: [],
      },
      path: 'tables[0].foreignKeys[0].referencedTable.name',
    },
    {
      payload: {
        tables: [tablePayload({ foreignKeys: [{ ...foreignKey, referencedColumns: [''] }] })],
        sequences: [],
      },
      path: 'tables[0].foreignKeys[0].referencedColumns[0]',
    },
  ]);

  const control = await resolvePayloadOk(t, {
    tables: [
      tablePayload({
        primaryKey: { columns: ['id'] },
        uniqueConstraints: [{ columns: ['a'] }],
        checkConstraints: [{ expression: 'a > 0' }],
        foreignKeys: [foreignKey],
      }),
    ],
    sequences: [],
  });
  const table = control.tables[0]!;
  assert.equal('name' in table.primaryKey!, false);
  assert.equal('name' in table.uniqueConstraints[0]!, false);
  assert.equal('name' in table.checkConstraints[0]!, false);
  assert.equal('name' in table.foreignKeys[0]!, false);
});

test('resolveWorkspace rejects an empty identifier in every remaining slot', async (t) => {
  await assertEmptyIdentifiers(t, [
    {
      payload: { tables: [], sequences: [sequencePayload({ schema: '' })] },
      path: 'sequences[0].schema',
    },
    {
      payload: { tables: [], sequences: [sequencePayload({ name: '' })] },
      path: 'sequences[0].name',
    },
    {
      payload: {
        tables: [],
        sequences: [
          sequencePayload({ ownedBy: { table: { schema: '', name: 'users' }, column: 'id' } }),
        ],
      },
      path: 'sequences[0].ownedBy.table.schema',
    },
    {
      payload: {
        tables: [],
        sequences: [
          sequencePayload({ ownedBy: { table: { schema: 'public', name: '' }, column: 'id' } }),
        ],
      },
      path: 'sequences[0].ownedBy.table.name',
    },
    {
      payload: {
        tables: [],
        sequences: [
          sequencePayload({ ownedBy: { table: { schema: 'public', name: 'users' }, column: '' } }),
        ],
      },
      path: 'sequences[0].ownedBy.column',
    },
    {
      payload: { tables: [], sequences: [], views: [viewPayload({ schema: '' })] },
      path: 'views[0].schema',
    },
    {
      payload: { tables: [], sequences: [], views: [viewPayload({ name: '' })] },
      path: 'views[0].name',
    },
    {
      payload: {
        tables: [
          tablePayload({
            columns: [columnWithIdentity({ sequenceName: { schema: '', name: 'users_id_seq' } })],
          }),
        ],
        sequences: [],
      },
      path: 'tables[0].columns[0].identity.sequenceName.schema',
    },
    {
      payload: {
        tables: [
          tablePayload({
            columns: [columnWithIdentity({ sequenceName: { schema: 'public', name: '' } })],
          }),
        ],
        sequences: [],
      },
      path: 'tables[0].columns[0].identity.sequenceName.name',
    },
  ]);

  const control = await resolvePayloadOk(t, {
    tables: [tablePayload({ columns: [columnWithIdentity({})] })],
    sequences: [sequencePayload()],
    views: [viewPayload()],
  });
  const identity = control.tables[0]!.columns[0]!.identity!;
  assert.equal('sequenceName' in identity, false);
  assert.equal('ownedBy' in control.sequences[0]!, false);
  assert.deepStrictEqual(control.views, [
    { schema: 'public', name: 'v', materialized: false, definition: 'SELECT 1' },
  ]);
});

/** A populated canonical model, as a committed model file would hold it. */
const POPULATED_MODEL_JSON = `{
  "tables": [
    {
      "schema": "public",
      "name": "users",
      "columns": [
        {
          "name": "id",
          "type": "bigint",
          "notNull": true,
          "default": "0",
          "identity": {
            "generated": "always",
            "sequenceName": { "schema": "public", "name": "users_id_seq" },
            "increment": "1",
            "minValue": "1",
            "maxValue": "9223372036854775807",
            "start": "1",
            "cache": "1",
            "cycle": false
          }
        },
        { "name": "email", "type": "text", "notNull": false }
      ],
      "primaryKey": { "name": "users_pkey", "columns": ["id"] },
      "foreignKeys": [
        {
          "columns": ["org_id"],
          "referencedTable": { "schema": "public", "name": "orgs" },
          "referencedColumns": ["id"],
          "onUpdate": "CASCADE",
          "onDelete": "SET NULL"
        }
      ],
      "uniqueConstraints": [{ "columns": ["email"] }],
      "checkConstraints": [{ "name": "users_email_check", "expression": "email <> ''" }],
      "indexes": [
        { "name": "users_email_idx", "unique": true, "columns": ["email"], "concurrently": true }
      ]
    }
  ],
  "sequences": [
    {
      "schema": "public",
      "name": "counter",
      "dataType": "integer",
      "increment": "-1",
      "minValue": "-2147483648",
      "maxValue": "-1",
      "start": "-1",
      "cache": "10",
      "cycle": true,
      "ownedBy": { "table": { "schema": "public", "name": "users" }, "column": "id" }
    }
  ]
}
`;

/** The model `POPULATED_MODEL_JSON` must read back as. */
const POPULATED_MODEL: Model = {
  tables: [
    {
      schema: 'public',
      name: 'users',
      columns: [
        {
          name: 'id',
          type: 'bigint',
          notNull: true,
          default: '0',
          identity: {
            generated: 'always',
            sequenceName: { schema: 'public', name: 'users_id_seq' },
            increment: '1',
            minValue: '1',
            maxValue: '9223372036854775807',
            start: '1',
            cache: '1',
            cycle: false,
          },
        },
        { name: 'email', type: 'text', notNull: false },
      ],
      primaryKey: { name: 'users_pkey', columns: ['id'] },
      foreignKeys: [
        {
          columns: ['org_id'],
          referencedTable: { schema: 'public', name: 'orgs' },
          referencedColumns: ['id'],
          onUpdate: 'CASCADE',
          onDelete: 'SET NULL',
        },
      ],
      uniqueConstraints: [{ columns: ['email'] }],
      checkConstraints: [{ name: 'users_email_check', expression: "email <> ''" }],
      indexes: [{ name: 'users_email_idx', unique: true, columns: ['email'], concurrently: true }],
      policies: [],
    },
  ],
  sequences: [
    {
      schema: 'public',
      name: 'counter',
      dataType: 'integer',
      increment: '-1',
      minValue: '-2147483648',
      maxValue: '-1',
      start: '-1',
      cache: '10',
      cycle: true,
      ownedBy: { table: { schema: 'public', name: 'users' }, column: 'id' },
    },
  ],
  views: [],
  extensions: [],
};

test('resolveWorkspace reads back a populated model written literally', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, POPULATED_MODEL_JSON);

  const resolved = await resolveOk(dir);

  assert.equal(resolved.root, dir);
  assert.deepStrictEqual(resolved.model, POPULATED_MODEL);
});

/** A hand-written model carrying every new constraint attribute. */
const ATTRIBUTE_MODEL_JSON = `{
  "tables": [
    {
      "schema": "public",
      "name": "users",
      "persistence": "unlogged",
      "columns": [
        {
          "name": "id",
          "type": "bigint",
          "notNull": true,
          "notNullName": "users_id_not_null",
          "default": "0",
          "collation": "app.ci_collation",
          "storage": "extended",
          "compression": "lz4"
        },
        { "name": "email", "type": "text", "notNull": false }
      ],
      "primaryKey": {
        "name": "users_pkey",
        "columns": ["id"],
        "deferrable": true,
        "initiallyDeferred": true
      },
      "foreignKeys": [
        {
          "name": "users_org_id_fkey",
          "columns": ["org_id"],
          "referencedTable": { "schema": "public", "name": "orgs" },
          "referencedColumns": ["id"],
          "onDelete": "CASCADE",
          "enforcement": "not-enforced",
          "deferrable": true,
          "initiallyDeferred": true
        }
      ],
      "uniqueConstraints": [
        { "columns": ["email"], "deferrable": true, "initiallyDeferred": true }
      ],
      "checkConstraints": [
        { "name": "users_email_check", "expression": "email <> ''", "enforcement": "not-valid" }
      ],
      "indexes": []
    }
  ],
  "sequences": []
}
`;

/** The model `ATTRIBUTE_MODEL_JSON` must read back as. */
const ATTRIBUTE_MODEL: Model = {
  tables: [
    {
      schema: 'public',
      name: 'users',
      persistence: 'unlogged',
      columns: [
        {
          name: 'id',
          type: 'bigint',
          notNull: true,
          notNullName: 'users_id_not_null',
          default: '0',
          collation: 'app.ci_collation',
          storage: 'extended',
          compression: 'lz4',
        },
        { name: 'email', type: 'text', notNull: false },
      ],
      primaryKey: {
        name: 'users_pkey',
        columns: ['id'],
        deferrable: true,
        initiallyDeferred: true,
      },
      foreignKeys: [
        {
          name: 'users_org_id_fkey',
          columns: ['org_id'],
          referencedTable: { schema: 'public', name: 'orgs' },
          referencedColumns: ['id'],
          onDelete: 'CASCADE',
          enforcement: 'not-enforced',
          deferrable: true,
          initiallyDeferred: true,
        },
      ],
      uniqueConstraints: [{ columns: ['email'], deferrable: true, initiallyDeferred: true }],
      checkConstraints: [
        { name: 'users_email_check', expression: "email <> ''", enforcement: 'not-valid' },
      ],
      indexes: [],
      policies: [],
    },
  ],
  sequences: [],
  views: [],
  extensions: [],
};

test('resolveWorkspace reads back every constraint attribute written literally', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, ATTRIBUTE_MODEL_JSON);

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, ATTRIBUTE_MODEL);
});

test('serializeModel emits the new attributes in declaration order', () => {
  const payload = JSON.parse(serializeModel(ATTRIBUTE_MODEL)) as {
    tables: Array<{
      columns: object[];
      primaryKey: object;
      foreignKeys: object[];
      uniqueConstraints: object[];
      checkConstraints: object[];
    }>;
  };
  const table = payload.tables[0]!;

  assert.deepStrictEqual(Object.keys(table.columns[0]!), [
    'name',
    'type',
    'notNull',
    'notNullName',
    'default',
    'collation',
    'storage',
    'compression',
  ]);
  assert.deepStrictEqual(Object.keys(table), [
    'schema',
    'name',
    'columns',
    'primaryKey',
    'foreignKeys',
    'uniqueConstraints',
    'checkConstraints',
    'indexes',
    'policies',
    'persistence',
  ]);
  assert.deepStrictEqual(Object.keys(table.primaryKey), [
    'name',
    'columns',
    'deferrable',
    'initiallyDeferred',
  ]);
  assert.deepStrictEqual(Object.keys(table.foreignKeys[0]!), [
    'name',
    'columns',
    'referencedTable',
    'referencedColumns',
    'onDelete',
    'enforcement',
    'deferrable',
    'initiallyDeferred',
  ]);
  assert.deepStrictEqual(Object.keys(table.uniqueConstraints[0]!), [
    'columns',
    'deferrable',
    'initiallyDeferred',
  ]);
  assert.deepStrictEqual(Object.keys(table.checkConstraints[0]!), [
    'name',
    'expression',
    'enforcement',
  ]);
});

/** A model exercising the optionals the serializers must round-trip, not only emit. */
const ROUND_TRIP_MODEL: Model = {
  tables: [
    {
      schema: 'public',
      name: 'users',
      columns: [
        {
          name: 'id',
          type: 'bigint',
          notNull: true,
          notNullName: 'users_id_not_null',
          identity: {
            generated: 'always',
            sequenceName: { schema: 'public', name: 'users_id_seq' },
            increment: '1',
            minValue: '1',
            maxValue: '9223372036854775807',
            start: '1',
            cache: '1',
            cycle: false,
          },
          collation: 'pg_catalog."C"',
          storage: 'main',
          compression: 'pglz',
        },
      ],
      primaryKey: { name: 'users_pkey', columns: ['id'], deferrable: true },
      persistence: 'unlogged',
      foreignKeys: [
        {
          name: 'users_org_id_fkey',
          columns: ['org_id'],
          referencedTable: { schema: 'public', name: 'orgs' },
          referencedColumns: ['id'],
          onUpdate: 'CASCADE',
          enforcement: 'not-enforced',
          deferrable: true,
          initiallyDeferred: true,
        },
      ],
      uniqueConstraints: [{ columns: ['email'], deferrable: true, initiallyDeferred: true }],
      checkConstraints: [{ expression: 'age >= 0', enforcement: 'not-valid' }],
      indexes: [{ name: 'users_email_idx', unique: true, columns: ['email'], concurrently: true }],
      policies: [],
    },
  ],
  sequences: [],
  views: [],
  extensions: [],
};

test('serializeModel round-trips a populated model through resolveWorkspace without loss', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, serializeModel(ROUND_TRIP_MODEL));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, ROUND_TRIP_MODEL);
});

/** A one-column model whose column optionally carries an explicit statistics target. */
function statisticsTargetModel(target: number | undefined): Model {
  return {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [
          {
            name: 'c',
            type: 'text',
            notNull: false,
            ...(target === undefined ? {} : { statisticsTarget: target }),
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
  };
}

test('serializeModel round-trips statistics targets 0, 500 and 10000 and omits absence', async (t) => {
  for (const target of [0, 500, 10000]) {
    const model = statisticsTargetModel(target);
    const bytes = serializeModel(model);
    assert.ok(bytes.includes(`"statisticsTarget": ${target}`));
    const dir = await fixtureDir(t);
    await writeWorkspace(dir, bytes);
    assert.deepStrictEqual((await resolveOk(dir)).model, model);
  }

  const absent = statisticsTargetModel(undefined);
  const bytes = serializeModel(absent);
  assert.equal(bytes.includes('statisticsTarget'), false);
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  assert.deepStrictEqual((await resolveOk(dir)).model, absent);
});

test('resolveWorkspace rejects invalid statistics targets with a named JSON path', async (t) => {
  const valid = JSON.parse(serializeModel(statisticsTargetModel(undefined))) as Record<
    string,
    unknown
  >;
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    [-1, 'a negative target'],
    [-5, 'another negative target'],
    [10001, 'a target above the maximum'],
    [1.5, 'a non-integer target'],
    [null, 'a null target'],
  ];
  for (const [target, reason] of cases) {
    const payload = {
      ...valid,
      tables: [
        {
          schema: 'public',
          name: 't',
          columns: [{ name: 'c', type: 'text', notNull: false, statisticsTarget: target }],
          foreignKeys: [],
          uniqueConstraints: [],
          checkConstraints: [],
          indexes: [],
        },
      ],
    };
    const dir = await fixtureDir(t);
    await writeWorkspace(dir, JSON.stringify(payload));

    const diagnostic = await resolveFail(dir);

    assert.equal(diagnostic.code, 'workspace-model-invalid', reason);
    assert.equal(
      diagnostic.message,
      'invalid model: tables[0].columns[0].statisticsTarget is not an integer between 0 and 10000',
      reason,
    );
  }
});

test('serializeModel keeps models without a statistics target byte-identical and readers accept them', async (t) => {
  const model = statisticsTargetModel(undefined);
  const bytes = serializeModel(model);
  assert.equal(bytes.includes('statisticsTarget'), false);
  const payload = JSON.parse(bytes) as { tables: Array<{ columns: object[] }> };
  assert.deepStrictEqual(Object.keys(payload.tables[0]!.columns[0]!), ['name', 'type', 'notNull']);

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  const resolved = await resolveOk(dir);
  assert.equal('statisticsTarget' in resolved.model.tables[0]!.columns[0]!, false);
  assert.equal(serializeModel(resolved.model), bytes);
});

test('serializeModel emits a column identity before its attributes, and persistence last', () => {
  const payload = JSON.parse(serializeModel(ROUND_TRIP_MODEL)) as {
    tables: Array<{ columns: object[]; persistence?: string }>;
  };

  assert.deepStrictEqual(Object.keys(payload.tables[0]!.columns[0]!), [
    'name',
    'type',
    'notNull',
    'notNullName',
    'identity',
    'collation',
    'storage',
    'compression',
  ]);
  assert.equal(payload.tables[0]!.persistence, 'unlogged');
});

/** A materialized view with two indexes, one named and one unnamed and concurrent. */
const MATVIEW_INDEX_MODEL: Model = {
  tables: [],
  sequences: [],
  views: [
    {
      schema: 'public',
      name: 'm',
      materialized: true,
      definition: 'SELECT 1',
      indexes: [
        { name: 'm_a_idx', unique: false, columns: ['a'] },
        { unique: true, columns: ['b'], concurrently: true },
      ],
    },
  ],
  extensions: [],
};

test('resolveWorkspace accepts an explicit empty indexes array on a materialized view', async (t) => {
  const model = await resolvePayloadOk(t, {
    tables: [],
    sequences: [],
    views: [viewPayload({ materialized: true, indexes: [] })],
  });

  // An empty array normalizes to absence, so a view without indexes stays byte-identical.
  assert.deepStrictEqual(model.views, [
    { schema: 'public', name: 'v', materialized: true, definition: 'SELECT 1' },
  ]);
});

test('resolveWorkspace rejects a non-empty indexes array on a plain view', async (t) => {
  const diagnostic = await resolvePayload(t, {
    tables: [],
    sequences: [],
    views: [viewPayload({ indexes: [{ name: 'v_a_idx', unique: false, columns: ['a'] }] })],
  });

  assert.equal(diagnostic.message, 'invalid model: views[0].indexes is not valid on a plain view');
});

test('serializeModel round-trips materialized-view indexes and leaves absent views unchanged', async (t) => {
  const bytes = serializeModel(MATVIEW_INDEX_MODEL);
  const payload = JSON.parse(bytes) as {
    views: Array<{ name: string; indexes?: readonly unknown[] }>;
  };

  assert.deepStrictEqual(payload.views[0]!.indexes, [
    { name: 'm_a_idx', unique: false, columns: ['a'] },
    { unique: true, columns: ['b'], concurrently: true },
  ]);

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  assert.deepStrictEqual((await resolveOk(dir)).model, MATVIEW_INDEX_MODEL);

  const bare = await resolvePayloadOk(t, {
    tables: [],
    sequences: [],
    views: [viewPayload({ materialized: true })],
  });
  assert.deepStrictEqual(bare.views, [
    { schema: 'public', name: 'v', materialized: true, definition: 'SELECT 1' },
  ]);
  assert.equal(serializeModel(bare).includes('"indexes"'), false);
});

test('resolveWorkspace walks up from a nested directory to the nearest root', async (t) => {
  const dir = await fixtureDir(t);
  await initOk(dir);
  const nested = join(dir, 'a', 'b', 'c');
  await mkdir(nested, { recursive: true });

  const resolved = await resolveOk(nested);

  assert.equal(resolved.root, dir);
  assert.deepStrictEqual(resolved.model, {
    tables: [],
    sequences: [],
    views: [],
    extensions: [],
  });
});

test('resolveWorkspace resolves the root given explicitly', async (t) => {
  const dir = await fixtureDir(t);
  await initOk(dir);

  const resolved = await resolveOk(dir);

  assert.equal(resolved.root, dir);
});

test('resolution treats a file component as absent and keeps walking to the workspace root', async (t) => {
  const dir = await fixtureDir(t);
  await initOk(dir);
  await writeFile(join(dir, 'blocker'), 'not a directory', 'utf8');

  const resolved = await resolveOk(join(dir, 'blocker', 'sub'));

  assert.equal(resolved.root, dir);
  assert.deepStrictEqual(resolved.model, {
    tables: [],
    sequences: [],
    views: [],
    extensions: [],
  });
});

test('resolveWorkspace returns the nearest of hand-crafted nested workspaces', async (t) => {
  const dir = await fixtureDir(t);
  const inner = join(dir, 'inner');
  await writeWorkspace(dir, '{"tables":[],"sequences":[]}');
  await writeWorkspace(inner, '{"tables":[],"sequences":[]}');

  const fromInside = await resolveOk(join(inner, 'sub'));
  assert.equal(fromInside.root, inner);

  const fromOuter = await resolveOk(dir);
  assert.equal(fromOuter.root, dir);
});

test('resolveWorkspace reports a corrupt nearest root instead of an outer one', async (t) => {
  const dir = await fixtureDir(t);
  await initOk(dir);
  const inner = join(dir, 'inner');
  await writeWorkspace(inner, '{"tables": ');

  const diagnostic = await resolveFail(join(inner, 'sub'));

  assert.equal(diagnostic.code, 'workspace-model-invalid');
});

test('initWorkspace creates the target directory and the exact empty model', async (t) => {
  const dir = await fixtureDir(t);
  const target = join(dir, 'workspace');

  const root = await initOk(target);

  assert.equal(root, target);
  assert.equal(
    await readFile(join(target, '.schemamill', 'model.json'), 'utf8'),
    EMPTY_MODEL_BYTES,
  );
});

test('initWorkspace writes a supplied model as canonical bytes and resolveWorkspace round-trips it', async (t) => {
  const dir = await fixtureDir(t);
  const target = join(dir, 'workspace');

  const result = await initWorkspace(target, POPULATED_MODEL);
  if (!result.ok) assert.fail(`expected init to succeed: ${result.diagnostic.message}`);

  const bytes = await readFile(modelPath(target), 'utf8');
  assert.equal(bytes, serializeModel(POPULATED_MODEL));
  assert.notEqual(bytes, EMPTY_MODEL_BYTES);

  const resolved = await resolveOk(target);
  assert.equal(resolved.root, target);
  assert.deepStrictEqual(resolved.model, POPULATED_MODEL);
});

test('initWorkspace refuses a target that is a file', async (t) => {
  const dir = await fixtureDir(t);
  const file = join(dir, 'file');
  await writeFile(file, 'not a directory', 'utf8');

  const diagnostic = await initFail(file);

  assert.equal(diagnostic.code, 'workspace-target-not-directory');
  assert.equal(diagnostic.message, `${file} is not a directory`);
});

test('initWorkspace refuses an existing workspace and names the repair', async (t) => {
  const dir = await fixtureDir(t);
  await initOk(dir);

  const diagnostic = await initFail(dir);

  assert.equal(diagnostic.code, 'workspace-already-exists');
  assert.equal(
    diagnostic.message,
    `workspace already exists at ${dir}: remove ${join(dir, '.schemamill')} to re-create it`,
  );
});

test('initWorkspace refuses a marker file as already existing', async (t) => {
  const dir = await fixtureDir(t);
  await writeFile(join(dir, '.schemamill'), 'stray entry', 'utf8');

  const diagnostic = await initFail(dir);

  assert.equal(diagnostic.code, 'workspace-already-exists');
  assert.ok(diagnostic.message.includes(`remove ${join(dir, '.schemamill')} to re-create it`));
});

test('initWorkspace refuses a directory inside an existing workspace', async (t) => {
  const dir = await fixtureDir(t);
  await initOk(dir);
  const nested = join(dir, 'nested');

  const diagnostic = await initFail(nested);

  assert.equal(diagnostic.code, 'workspace-inside-workspace');
  assert.equal(diagnostic.message, `${nested} is inside the workspace at ${dir}`);
});

test('initWorkspace refuses an EACCES ancestor marker without creating a workspace', async (t) => {
  await assertAncestorRefusal(t, 'EACCES');
});

test('initWorkspace refuses an EPERM ancestor marker without creating a workspace', async (t) => {
  await assertAncestorRefusal(t, 'EPERM');
});

test('initWorkspace still swallows a non-permission ancestor stat error', async (t) => {
  const dir = await fixtureDir(t);
  // No real marker: the injected ELOOP is the only reason the walk could stop.
  const ancestorMarker = join(dir, WORKSPACE_DIR_NAME);
  const target = join(dir, 'workspace');
  await mkdir(target);
  patchAncestorStat(t, ancestorMarker, 'ELOOP', 'simulated ELOOP on ancestor marker');

  const root = await initOk(target);

  assert.equal(root, target);
  assert.equal(await readFile(modelPath(target), 'utf8'), EMPTY_MODEL_BYTES);
});

test('initWorkspace allows a workspace that contains another', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(join(dir, 'inner'), '{"tables":[],"sequences":[]}');

  const root = await initOk(dir);

  assert.equal(root, dir);
  assert.equal(await readFile(modelPath(dir), 'utf8'), EMPTY_MODEL_BYTES);
});

test('initWorkspace removes the marker when the model write fails', async (t) => {
  const dir = await fixtureDir(t);
  const target = join(dir, 'workspace');
  // Throwing getter: serializeModel throws before writeFile, so writeModelFile's temp-file rm arm is not exercised here (writer tests cover it).
  const failingModel = {
    get tables() {
      throw new Error('boom');
    },
    sequences: [],
    views: [],
    extensions: [],
  } as unknown as Model;

  const result = await initWorkspace(target, failingModel);

  assert.equal(result.ok, false);
  if (result.ok) assert.fail('expected init to fail');
  assert.equal(result.diagnostic.code, 'workspace-io');
  assert.ok(result.diagnostic.message.startsWith(`cannot write ${modelPath(target)}: `));
  assert.ok(result.diagnostic.message.includes('boom'));
  await assert.rejects(stat(join(target, WORKSPACE_DIR_NAME)), { code: 'ENOENT' });
});

test('writeWorkspaceModel writes the canonical model bytes and returns the resolved root', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);

  const result = await writeWorkspaceModel(dir, ROUND_TRIP_MODEL);

  assert.deepStrictEqual(result, { ok: true, root: dir });
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(ROUND_TRIP_MODEL));
  const resolved = await resolveOk(dir);
  assert.deepStrictEqual(resolved.model, ROUND_TRIP_MODEL);
});

test('writeWorkspaceModel replaces the previous bytes and leaves no temp file', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const previous = await readFile(modelPath(dir), 'utf8');

  const root = await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(root, dir);
  const bytes = await readFile(modelPath(dir), 'utf8');
  assert.equal(bytes, serializeModel(ROUND_TRIP_MODEL));
  assert.notEqual(bytes, previous);
  assert.deepStrictEqual(await tempEntries(join(dir, WORKSPACE_DIR_NAME)), []);
});

test('writeWorkspaceModel replaces the directory entry, not the inode a hard link shares', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const backup = join(dir, 'backup.json');
  try {
    await link(modelPath(dir), backup);
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
    if (code === 'ENOSYS' || code === 'EPERM' || code === 'EACCES' || code === 'EXDEV') {
      t.skip('hard links are unsupported here');
      return;
    }
    throw error;
  }

  await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(await readFile(backup, 'utf8'), serializeModel(POPULATED_MODEL));
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(ROUND_TRIP_MODEL));
});

test('writeWorkspaceModel resolves the root from a nested start path', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const nested = join(dir, 'a', 'b');
  await mkdir(nested, { recursive: true });

  const root = await writeOk(nested, ROUND_TRIP_MODEL);

  assert.equal(root, dir);
  const resolved = await resolveOk(dir);
  assert.deepStrictEqual(resolved.model, ROUND_TRIP_MODEL);
});

test('writeWorkspaceModel reports workspace-not-found and creates nothing', async (t) => {
  const dir = await fixtureDir(t);

  const diagnostic = await writeFail(dir, ROUND_TRIP_MODEL);

  assert.equal(diagnostic.code, 'workspace-not-found');
  assert.equal(diagnostic.message, `no workspace found from ${dir}`);
  await assert.rejects(stat(join(dir, WORKSPACE_DIR_NAME)), { code: 'ENOENT' });
  assert.deepStrictEqual(await readdir(dir), []);
});

test('writeWorkspaceModel repairs a corrupt model file', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, '{ not json');

  const root = await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(root, dir);
  const resolved = await resolveOk(dir);
  assert.deepStrictEqual(resolved.model, ROUND_TRIP_MODEL);
});

test('writeWorkspaceModel writes a model into a marker that has none', async (t) => {
  const dir = await fixtureDir(t);
  await mkdir(join(dir, WORKSPACE_DIR_NAME));

  const root = await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(root, dir);
  const resolved = await resolveOk(dir);
  assert.deepStrictEqual(resolved.model, ROUND_TRIP_MODEL);
});

test('writeWorkspaceModel reports workspace-io when the temp file cannot be created', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);

  await chmod(marker, 0o500);
  try {
    if (canWrite(marker)) {
      t.skip('a mode-0500 directory is still writable (running as root)');
      return;
    }

    const diagnostic = await writeFail(dir, ROUND_TRIP_MODEL);

    assert.equal(diagnostic.code, 'workspace-io');
    assert.ok(diagnostic.message.startsWith(`cannot write ${modelPath(dir)}: `));
    assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(POPULATED_MODEL));
    assert.deepStrictEqual(await tempEntries(marker), []);
  } finally {
    await chmod(marker, 0o700);
  }
});

test('writeWorkspaceModel reports workspace-io and cleans the temp file when the rename fails', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);
  await rm(modelPath(dir));
  await mkdir(modelPath(dir));
  await writeFile(join(modelPath(dir), 'keep'), 'x', 'utf8');

  const diagnostic = await writeFail(dir, ROUND_TRIP_MODEL);

  assert.equal(diagnostic.code, 'workspace-io');
  assert.ok(diagnostic.message.startsWith(`cannot write ${modelPath(dir)}: `));
  assert.deepStrictEqual(await tempEntries(marker), []);
  assert.ok((await stat(modelPath(dir))).isDirectory());
  assert.equal(await readFile(join(modelPath(dir), 'keep'), 'utf8'), 'x');
});

test('resolveWorkspace reads a model without a views field as no views', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, '{"tables":[],"sequences":[]}');

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, {
    tables: [],
    sequences: [],
    views: [],
    extensions: [],
  });
});

test('serializeModel emits views after sequences, sorted, with the check option last', () => {
  const model: Model = {
    tables: [],
    sequences: [],
    views: [
      { schema: 'public', name: 'z', materialized: true, definition: 'SELECT 2' },
      {
        schema: 'public',
        name: 'c',
        materialized: false,
        definition: 'SELECT 3',
        checkOption: 'local',
      },
      { schema: 'app', name: 'a', materialized: false, definition: 'SELECT 1' },
    ],
    extensions: [],
  };
  const expected = [
    '{',
    '  "tables": [],',
    '  "sequences": [],',
    '  "views": [',
    '    {',
    '      "schema": "app",',
    '      "name": "a",',
    '      "materialized": false,',
    '      "definition": "SELECT 1"',
    '    },',
    '    {',
    '      "schema": "public",',
    '      "name": "c",',
    '      "materialized": false,',
    '      "definition": "SELECT 3",',
    '      "checkOption": "local"',
    '    },',
    '    {',
    '      "schema": "public",',
    '      "name": "z",',
    '      "materialized": true,',
    '      "definition": "SELECT 2"',
    '    }',
    '  ],',
    '  "extensions": []',
    '}',
    '',
  ].join('\n');

  assert.equal(serializeModel(model), expected);
});

test('serializeModel round-trips views through resolveWorkspace without loss', async (t) => {
  const dir = await fixtureDir(t);
  const model: Model = {
    tables: [],
    sequences: [],
    views: [
      {
        schema: 'public',
        name: 'active',
        materialized: false,
        definition: 'SELECT 1',
        checkOption: 'cascaded',
      },
      { schema: 'public', name: 'totals', materialized: true, definition: 'SELECT 2' },
    ],
    extensions: [],
  };
  await writeWorkspace(dir, serializeModel(model));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, model);
});

test('serializeModel round-trips view output columns, including unknown types, without loss', async (t) => {
  const dir = await fixtureDir(t);
  const model: Model = {
    tables: [],
    sequences: [],
    views: [
      {
        schema: 'public',
        name: 'catalog',
        materialized: false,
        definition: 'SELECT 1 AS a',
        columns: [{ name: 'a', type: 'integer' }],
      },
      {
        schema: 'public',
        name: 'dump',
        materialized: false,
        definition: 'SELECT 2 AS b',
        columns: [{ name: 'b', type: '' }],
      },
      { schema: 'public', name: 'unknown', materialized: false, definition: 'SELECT 3' },
    ],
    extensions: [],
  };
  await writeWorkspace(dir, serializeModel(model));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, model);
  const serialized = serializeModel(model);
  assert.match(serialized, /"columns": \[/);
  assert.match(serialized, /"name": "a",\s*"type": "integer"/);
  assert.doesNotMatch(serialized.slice(serialized.indexOf('"name": "unknown"')), /"columns"/);
});

/** A model whose identity column and view output column may each carry a comment. */
function commentCarrierModel(
  identityComment: string | undefined,
  viewColumnComment: string | undefined,
): Model {
  return {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [
          {
            name: 'id',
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
              ...(identityComment === undefined ? {} : { comment: identityComment }),
            },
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
    views: [
      {
        schema: 'public',
        name: 'v',
        materialized: false,
        definition: 'SELECT id AS a FROM t',
        columns: [
          {
            name: 'a',
            type: 'bigint',
            ...(viewColumnComment === undefined ? {} : { comment: viewColumnComment }),
          },
        ],
      },
    ],
    extensions: [],
  };
}

test('serializeModel round-trips identity and view output column comments without loss', async (t) => {
  const model = commentCarrierModel('identity comment', 'view column comment');
  const bytes = serializeModel(model);

  assert.match(bytes, /"comment": "identity comment"/);
  assert.match(bytes, /"comment": "view column comment"/);

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, model);
  assert.equal(serializeModel(resolved.model), bytes);
});

// shipped-behavior guard, NOT red-first evidence
test('serializeModel keeps identity and view output columns byte-identical when comments are absent', async (t) => {
  const model = commentCarrierModel(undefined, undefined);
  const bytes = serializeModel(model);

  assert.equal(bytes.includes('"comment"'), false);
  const payload = JSON.parse(bytes) as {
    tables: Array<{ columns: Array<{ identity: Record<string, unknown> }> }>;
    views: Array<{ columns: Array<Record<string, unknown>> }>;
  };
  assert.deepStrictEqual(Object.keys(payload.tables[0]!.columns[0]!.identity), [
    'generated',
    'increment',
    'minValue',
    'maxValue',
    'start',
    'cache',
    'cycle',
  ]);
  assert.deepStrictEqual(Object.keys(payload.views[0]!.columns[0]!), ['name', 'type']);

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  const resolved = await resolveOk(dir);

  assert.equal('comment' in resolved.model.tables[0]!.columns[0]!.identity!, false);
  assert.equal('comment' in resolved.model.views[0]!.columns![0]!, false);
  assert.equal(serializeModel(resolved.model), bytes);
});

// shipped-behavior guard, NOT red-first evidence
test('resolveWorkspace fails closed on an unknown key inside an identity or view output column', async (t) => {
  const identityDiagnostic = await resolvePayload(t, {
    tables: [tablePayload({ columns: [columnWithIdentity({ bogus: true })] })],
    sequences: [],
  });
  assert.equal(identityDiagnostic.code, 'workspace-model-invalid');
  assert.equal(
    identityDiagnostic.message,
    'invalid model: unknown field tables[0].columns[0].identity.bogus',
  );

  const columnDiagnostic = await resolvePayload(t, {
    tables: [],
    sequences: [],
    views: [viewPayload({ columns: [{ name: 'a', type: 'integer', bogus: true }] })],
  });
  assert.equal(columnDiagnostic.code, 'workspace-model-invalid');
  assert.equal(columnDiagnostic.message, 'invalid model: unknown field views[0].columns[0].bogus');
});

test('serializeModel round-trips view dependencies and rejects an unknown dependency kind', async (t) => {
  const dir = await fixtureDir(t);
  const model: Model = {
    tables: [],
    sequences: [],
    views: [
      { schema: 'public', name: 'bare', materialized: false, definition: 'SELECT 2' },
      {
        schema: 'public',
        name: 'dependent',
        materialized: false,
        definition: 'SELECT 1',
        dependsOn: [
          { kind: 'view', schema: 'public', name: 'base' },
          { kind: 'relation', schema: 'app', name: 'events' },
        ],
      },
    ],
    extensions: [],
  };
  await writeWorkspace(dir, serializeModel(model));

  const resolved = await resolveOk(dir);
  assert.deepStrictEqual(resolved.model, model);
  assert.equal(serializeModel(resolved.model), serializeModel(model));

  const bad = JSON.stringify({
    tables: [],
    sequences: [],
    views: [viewPayload({ dependsOn: [{ kind: 'edge', schema: 'public', name: 'base' }] })],
  });
  await writeWorkspace(dir, bad);
  assert.equal(
    (await resolveFail(dir)).message,
    'invalid model: views[0].dependsOn[0].kind is not a valid view dependency kind',
  );
});

test('serializeModel round-trips extensions with and without a comment without loss', async (t) => {
  const dir = await fixtureDir(t);
  const model: Model = {
    tables: [],
    sequences: [],
    views: [],
    extensions: [
      { schema: 'public', name: 'hstore', comment: 'key/value store' },
      { schema: 'app', name: 'pgcrypto' },
    ],
  };
  await writeWorkspace(dir, serializeModel(model));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, model);
});

test('resolveWorkspace reads a model without an extensions field as no extensions', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, '{"tables":[],"sequences":[],"views":[]}');

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, {
    tables: [],
    sequences: [],
    views: [],
    extensions: [],
  });
});

test('resolveWorkspace fails closed when extensions is null or not an array', async (t) => {
  for (const extensions of [null, {}]) {
    const diagnostic = await resolvePayload(t, {
      tables: [],
      sequences: [],
      views: [],
      extensions,
    });

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, 'invalid model: extensions is not an array');
  }
});

test('resolveWorkspace fails closed on an unknown extension key', async (t) => {
  const diagnostic = await resolvePayload(t, {
    tables: [],
    sequences: [],
    views: [],
    extensions: [extensionPayload({ bogus: true })],
  });

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.equal(diagnostic.message, 'invalid model: unknown field extensions[0].bogus');
});

test('resolveWorkspace requires a non-empty extension name and schema', async (t) => {
  const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
    [extensionPayload({ name: '' }), 'invalid model: extensions[0].name is not a non-empty string'],
    [extensionPayload({ name: 1 }), 'invalid model: extensions[0].name is not a string'],
    [
      extensionPayload({ schema: '' }),
      'invalid model: extensions[0].schema is not a non-empty string',
    ],
    [extensionPayload({ schema: 1 }), 'invalid model: extensions[0].schema is not a string'],
  ];

  for (const [extension, message] of cases) {
    const diagnostic = await resolvePayload(t, {
      tables: [],
      sequences: [],
      views: [],
      extensions: [extension],
    });

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, message);
  }
});

test('resolveWorkspace fails closed on an invalid extension comment', async (t) => {
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    ['', 'invalid model: extensions[0].comment is not a non-empty string'],
    [123, 'invalid model: extensions[0].comment is not a string'],
    ['before\u0000after', 'invalid model: extensions[0].comment must not contain a NUL character'],
  ];

  for (const [comment, message] of cases) {
    const diagnostic = await resolvePayload(t, {
      tables: [],
      sequences: [],
      views: [],
      extensions: [extensionPayload({ comment })],
    });

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, message);
  }
});

test('serializeModel emits extensions after views, name-sorted, schema before name, comment last', () => {
  const model: Model = {
    tables: [],
    sequences: [],
    views: [],
    extensions: [
      { schema: 'app', name: 'z', comment: 'last' },
      { schema: 'public', name: 'a' },
    ],
  };
  const text = serializeModel(model);

  assert.ok(
    text.includes(
      [
        '  "views": [],',
        '  "extensions": [',
        '    {',
        '      "schema": "public",',
        '      "name": "a"',
        '    },',
        '    {',
        '      "schema": "app",',
        '      "name": "z",',
        '      "comment": "last"',
        '    }',
        '  ]',
      ].join('\n'),
    ),
    text,
  );
  const payload = JSON.parse(text) as { extensions: object[] };
  assert.deepStrictEqual(Object.keys(payload.extensions[1]!), ['schema', 'name', 'comment']);
});

test('serializeModel pins declaration order and omits undefined optionals', () => {
  const model: Model = {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [{ name: 'c', type: 'text', notNull: true }],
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
  };
  const expected = [
    '{',
    '  "tables": [',
    '    {',
    '      "schema": "public",',
    '      "name": "t",',
    '      "columns": [',
    '        {',
    '          "name": "c",',
    '          "type": "text",',
    '          "notNull": true',
    '        }',
    '      ],',
    '      "foreignKeys": [],',
    '      "uniqueConstraints": [],',
    '      "checkConstraints": [],',
    '      "indexes": [],',
    '      "policies": []',
    '    }',
    '  ],',
    '  "sequences": [],',
    '  "views": [],',
    '  "extensions": []',
    '}',
    '',
  ].join('\n');

  assert.equal(serializeModel(model), expected);
});

test('serializeModel is deterministic and re-sorts tables and sequences canonically', () => {
  const model: Model = {
    tables: [minimalTable('public', 'z'), minimalTable('app', 'b'), minimalTable('app', 'a')],
    sequences: [
      effectiveSequence({ schema: 'public', name: 'z' }),
      effectiveSequence({ schema: 'public', name: 'a' }),
    ],
    views: [],
    extensions: [],
  };
  const reordered: Model = {
    tables: [...model.tables].reverse(),
    sequences: [...model.sequences].reverse(),
    views: [],
    extensions: [],
  };

  assert.equal(serializeModel(model), serializeModel(reordered));

  const payload = JSON.parse(serializeModel(model)) as {
    tables: Array<{ schema: string; name: string }>;
    sequences: Array<{ schema: string; name: string }>;
  };
  assert.deepStrictEqual(
    payload.tables.map((table) => `${table.schema}.${table.name}`),
    ['app.a', 'app.b', 'public.z'],
  );
  assert.deepStrictEqual(
    payload.sequences.map((sequence) => `${sequence.schema}.${sequence.name}`),
    ['public.a', 'public.z'],
  );
  assert.deepStrictEqual(
    model.tables.map((table) => table.name),
    ['z', 'b', 'a'],
  );
});

/** A comment carrying every character class JSON escaping and PostgreSQL text must preserve. */
const FIDELITY_COMMENT = 'it\'s a \\ backslash\nnewline\ttab "quoted"; $body$ naïve — 終';

/** A model with a comment on every entity kind. */
const COMMENTED_MODEL: Model = {
  tables: [
    {
      schema: 'public',
      name: 'users',
      comment: 'user accounts',
      columns: [
        { name: 'id', type: 'bigint', notNull: true, comment: 'surrogate key' },
        { name: 'email', type: 'text', notNull: false },
      ],
      primaryKey: { name: 'users_pkey', columns: ['id'], comment: 'primary key' },
      foreignKeys: [
        {
          name: 'users_org_id_fkey',
          columns: ['org_id'],
          referencedTable: { schema: 'public', name: 'orgs' },
          referencedColumns: ['id'],
          comment: 'owning organisation',
        },
      ],
      uniqueConstraints: [{ columns: ['email'], comment: 'one account per address' }],
      checkConstraints: [{ expression: 'age >= 0', comment: 'no negative ages' }],
      indexes: [
        {
          name: 'users_email_idx',
          unique: true,
          columns: ['email'],
          comment: 'lookup by email',
        },
      ],
      policies: [],
    },
  ],
  sequences: [
    {
      schema: 'public',
      name: 'counter',
      dataType: 'bigint',
      increment: '1',
      minValue: '1',
      maxValue: '9223372036854775807',
      start: '1',
      cache: '1',
      cycle: false,
      comment: 'shared counter',
    },
  ],
  views: [
    {
      schema: 'public',
      name: 'active',
      materialized: false,
      definition: 'SELECT 1',
      comment: 'active rows',
    },
  ],
  extensions: [],
};

test('serializeModel round-trips a comment on every entity kind through resolveWorkspace', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, serializeModel(COMMENTED_MODEL));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, COMMENTED_MODEL);
});

test('serializeModel emits each entity comment as its last key', () => {
  const payload = JSON.parse(serializeModel(COMMENTED_MODEL)) as {
    tables: Array<{
      columns: object[];
      primaryKey: object;
      foreignKeys: object[];
      uniqueConstraints: object[];
      checkConstraints: object[];
      indexes: object[];
    }>;
    sequences: object[];
    views: object[];
  };
  const table = payload.tables[0]!;
  const entities: readonly object[] = [
    table,
    table.columns[0]!,
    table.primaryKey,
    table.uniqueConstraints[0]!,
    table.checkConstraints[0]!,
    table.foreignKeys[0]!,
    table.indexes[0]!,
    payload.sequences[0]!,
    payload.views[0]!,
  ];

  for (const entity of entities) {
    assert.equal(Object.keys(entity).at(-1), 'comment');
  }
});

test('serializeModel round-trips comment text with escapes and unicode byte-exactly', async (t) => {
  const model: Model = {
    tables: [
      {
        schema: 'public',
        name: 'notes',
        comment: FIDELITY_COMMENT,
        columns: [],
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
  };
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, serializeModel(model));

  const resolved = await resolveOk(dir);

  assert.equal(resolved.model.tables[0]!.comment, FIDELITY_COMMENT);
  assert.deepStrictEqual(resolved.model, model);
});

/**
 * One valid model payload per entity kind, each carrying `comment` on that kind alone, paired
 * with the JSON path where a parse failure must name it.
 */
function commentPayloads(comment: unknown): ReadonlyArray<readonly [string, unknown]> {
  return [
    ['tables[0].comment', { tables: [tablePayload({ comment })], sequences: [], views: [] }],
    [
      'tables[0].columns[0].comment',
      {
        tables: [tablePayload({ columns: [{ name: 'c', type: 'text', notNull: false, comment }] })],
        sequences: [],
        views: [],
      },
    ],
    [
      'tables[0].primaryKey.comment',
      {
        tables: [tablePayload({ primaryKey: { columns: ['c'], comment } })],
        sequences: [],
        views: [],
      },
    ],
    [
      'tables[0].uniqueConstraints[0].comment',
      {
        tables: [tablePayload({ uniqueConstraints: [{ columns: ['c'], comment }] })],
        sequences: [],
        views: [],
      },
    ],
    [
      'tables[0].checkConstraints[0].comment',
      {
        tables: [tablePayload({ checkConstraints: [{ expression: 'c > 0', comment }] })],
        sequences: [],
        views: [],
      },
    ],
    [
      'tables[0].foreignKeys[0].comment',
      {
        tables: [
          tablePayload({
            foreignKeys: [
              {
                columns: ['org_id'],
                referencedTable: { schema: 'public', name: 'orgs' },
                referencedColumns: ['id'],
                comment,
              },
            ],
          }),
        ],
        sequences: [],
        views: [],
      },
    ],
    [
      'tables[0].indexes[0].comment',
      {
        tables: [tablePayload({ indexes: [{ unique: false, columns: ['c'], comment }] })],
        sequences: [],
        views: [],
      },
    ],
    ['sequences[0].comment', { tables: [], sequences: [sequencePayload({ comment })], views: [] }],
    ['views[0].comment', { tables: [], sequences: [], views: [viewPayload({ comment })] }],
  ];
}

test('resolveWorkspace fails closed on an empty comment at every entity kind', async (t) => {
  for (const [path, payload] of commentPayloads('')) {
    const diagnostic = await resolvePayload(t, payload);

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, `invalid model: ${path} is not a non-empty string`);
  }
});

test('resolveWorkspace fails closed on a non-string comment at every entity kind', async (t) => {
  for (const [path, payload] of commentPayloads(123)) {
    const diagnostic = await resolvePayload(t, payload);

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, `invalid model: ${path} is not a string`);
  }
});

test('resolveWorkspace fails closed on a comment containing NUL at every entity kind', async (t) => {
  for (const [path, payload] of commentPayloads('before\u0000after')) {
    const diagnostic = await resolvePayload(t, payload);

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, `invalid model: ${path} must not contain a NUL character`);
  }
});

/** A pre-comment workspace model: all nine entity kinds, no `comment` key anywhere. */
const OLDER_MODEL: Model = {
  tables: [
    {
      schema: 'public',
      name: 'users',
      columns: [{ name: 'id', type: 'bigint', notNull: true }],
      primaryKey: { name: 'users_pkey', columns: ['id'] },
      foreignKeys: [
        {
          name: 'users_org_id_fkey',
          columns: ['org_id'],
          referencedTable: { schema: 'public', name: 'orgs' },
          referencedColumns: ['id'],
        },
      ],
      uniqueConstraints: [{ columns: ['email'] }],
      checkConstraints: [{ expression: 'age >= 0' }],
      indexes: [{ name: 'users_email_idx', unique: true, columns: ['email'] }],
      policies: [],
    },
  ],
  sequences: [
    {
      schema: 'public',
      name: 'counter',
      dataType: 'bigint',
      increment: '1',
      minValue: '1',
      maxValue: '9223372036854775807',
      start: '1',
      cache: '1',
      cycle: false,
    },
  ],
  views: [{ schema: 'public', name: 'active', materialized: false, definition: 'SELECT 1' }],
  extensions: [],
};

test('resolveWorkspace reads a pre-comment model as entities without a comment property', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, JSON.stringify(OLDER_MODEL, null, 2));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, OLDER_MODEL);
  const table = resolved.model.tables[0]!;
  const entities: readonly object[] = [
    table,
    table.columns[0]!,
    table.primaryKey!,
    table.foreignKeys[0]!,
    table.uniqueConstraints[0]!,
    table.checkConstraints[0]!,
    table.indexes[0]!,
    resolved.model.sequences[0]!,
    resolved.model.views[0]!,
  ];
  for (const entity of entities) assert.equal('comment' in entity, false);
});

/** Asserts a payload fails with the exact non-empty-list message naming its path. */
async function assertEmptyIdentifierList(
  context: TestContext,
  payload: unknown,
  path: string,
): Promise<void> {
  const diagnostic = await resolvePayload(context, payload);

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.equal(diagnostic.message, `invalid model: ${path} is not a non-empty list`);
}

test('resolveWorkspace rejects an empty primary-key column list', async (t) => {
  await assertEmptyIdentifierList(
    t,
    {
      tables: [
        tablePayload({
          columns: [{ name: 'id', type: 'bigint', notNull: true }],
          primaryKey: { columns: [] },
        }),
      ],
      sequences: [],
    },
    'tables[0].primaryKey.columns',
  );
});

test('resolveWorkspace rejects an empty unique-constraint column list', async (t) => {
  await assertEmptyIdentifierList(
    t,
    {
      tables: [
        tablePayload({
          columns: [{ name: 'id', type: 'bigint', notNull: true }],
          uniqueConstraints: [{ columns: [] }],
        }),
      ],
      sequences: [],
    },
    'tables[0].uniqueConstraints[0].columns',
  );
});

test('resolveWorkspace rejects an empty foreign-key column list', async (t) => {
  await assertEmptyIdentifierList(
    t,
    {
      tables: [
        tablePayload({
          columns: [{ name: 'org_id', type: 'bigint', notNull: true }],
          foreignKeys: [
            {
              columns: [],
              referencedTable: { schema: 'public', name: 'orgs' },
              referencedColumns: ['id'],
            },
          ],
        }),
      ],
      sequences: [],
    },
    'tables[0].foreignKeys[0].columns',
  );
});

test('resolveWorkspace rejects an empty index column list', async (t) => {
  await assertEmptyIdentifierList(
    t,
    {
      tables: [
        tablePayload({
          columns: [{ name: 'id', type: 'bigint', notNull: true }],
          indexes: [{ unique: false, columns: [] }],
        }),
      ],
      sequences: [],
    },
    'tables[0].indexes[0].columns',
  );
});

test('resolveWorkspace accepts and round-trips an empty foreign-key referencedColumns list', async (t) => {
  const model: Model = {
    tables: [
      {
        schema: 'public',
        name: 'child',
        columns: [{ name: 'org_id', type: 'bigint', notNull: true }],
        foreignKeys: [
          {
            columns: ['org_id'],
            referencedTable: { schema: 'public', name: 'orgs' },
            referencedColumns: [],
          },
        ],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  };

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, serializeModel(model));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, model);
  assert.deepStrictEqual(resolved.model.tables[0]!.foreignKeys[0]!.referencedColumns, []);
});

/** One rejection: an otherwise valid payload with exactly one empty non-identifier string. */
interface EmptyNonIdentifierString {
  readonly payload: unknown;
  /** The only slot the payload corrupts, and the path the diagnostic must name. */
  readonly path: string;
}

/** Asserts each row fails with the exact non-empty-string message naming its path. */
async function assertEmptyNonIdentifierStrings(
  context: TestContext,
  rows: readonly EmptyNonIdentifierString[],
): Promise<void> {
  for (const { payload, path } of rows) {
    const diagnostic = await resolvePayload(context, payload);

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.equal(diagnostic.message, `invalid model: ${path} is not a non-empty string`);
  }
}

test('resolveWorkspace rejects an empty column type', async (t) => {
  await assertEmptyNonIdentifierStrings(t, [
    {
      payload: {
        tables: [tablePayload({ columns: [{ name: 'c', type: '', notNull: false }] })],
        sequences: [],
      },
      path: 'tables[0].columns[0].type',
    },
  ]);
});

test('resolveWorkspace rejects an empty column default', async (t) => {
  await assertEmptyNonIdentifierStrings(t, [
    {
      payload: {
        tables: [
          tablePayload({ columns: [{ name: 'c', type: 'text', notNull: false, default: '' }] }),
        ],
        sequences: [],
      },
      path: 'tables[0].columns[0].default',
    },
  ]);
});

test('resolveWorkspace rejects an empty check-constraint expression', async (t) => {
  await assertEmptyNonIdentifierStrings(t, [
    {
      payload: {
        tables: [tablePayload({ checkConstraints: [{ expression: '' }] })],
        sequences: [],
      },
      path: 'tables[0].checkConstraints[0].expression',
    },
  ]);
});

test('resolveWorkspace rejects an empty view definition', async (t) => {
  await assertEmptyNonIdentifierStrings(t, [
    {
      payload: { tables: [], sequences: [], views: [viewPayload({ definition: '' })] },
      path: 'views[0].definition',
    },
  ]);
});

test('resolveWorkspace accepts and round-trips real non-identifier string values', async (t) => {
  const model: Model = {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [{ name: 'c', type: 'bigint', notNull: false, default: '0' }],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [{ expression: 'c > 0' }],
        indexes: [],
        policies: [],
      },
    ],
    sequences: [],
    views: [{ schema: 'public', name: 'v', materialized: false, definition: 'SELECT 1' }],
    extensions: [],
  };

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, serializeModel(model));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, model);
});

test('resolveWorkspace accepts a column with the default key omitted', async (t) => {
  const model = await resolvePayloadOk(t, {
    tables: [tablePayload({ columns: [{ name: 'c', type: 'text', notNull: false }] })],
    sequences: [],
  });

  assert.deepStrictEqual(model.tables[0]!.columns, [{ name: 'c', type: 'text', notNull: false }]);
  assert.equal('default' in model.tables[0]!.columns[0]!, false);
});

test('serializeModel round-trips notNullComment on an unnamed NOT NULL column', async (t) => {
  const model: Model = {
    tables: [
      {
        ...minimalTable('public', 't'),
        columns: [{ name: 'c', type: 'text', notNull: true, notNullComment: 'not null note' }],
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  };

  const bytes = serializeModel(model);
  assert.ok(bytes.includes('"notNullComment": "not null note"'));

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  assert.deepStrictEqual((await resolveOk(dir)).model, model);
});

test('resolveWorkspace rejects notNullComment on a nullable column', async (t) => {
  const diagnostic = await resolvePayload(t, {
    tables: [
      tablePayload({
        columns: [{ name: 'c', type: 'text', notNull: false, notNullComment: 'note' }],
      }),
    ],
    sequences: [],
  });

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.equal(
    diagnostic.message,
    'invalid model: tables[0].columns[0].notNullComment is only valid on a NOT NULL column',
  );
});

test('resolveWorkspace rejects an empty or NUL notNullComment', async (t) => {
  for (const value of ['', 'bad\u0000comment']) {
    const diagnostic = await resolvePayload(t, {
      tables: [
        tablePayload({
          columns: [{ name: 'c', type: 'text', notNull: true, notNullComment: value }],
        }),
      ],
      sequences: [],
    });

    assert.equal(diagnostic.code, 'workspace-model-invalid');
    assert.match(diagnostic.message, /^invalid model: tables\[0\]\.columns\[0\]\.notNullComment/);
  }
});

test('serializeModel round-trips expression, partial, and covering index fields', async (t) => {
  const model: Model = {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [
          {
            name: 't_expr_idx',
            unique: false,
            columns: ['a', { expression: 'lower(b)' }],
            include: ['c', 'd'],
            where: 'a > 0',
          },
        ],
        policies: [],
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  };
  const bytes = serializeModel(model);
  const payload = JSON.parse(bytes) as { tables: Array<{ indexes: unknown[] }> };
  assert.deepStrictEqual(payload.tables[0]!.indexes, [
    {
      name: 't_expr_idx',
      unique: false,
      columns: ['a', { expression: 'lower(b)' }],
      include: ['c', 'd'],
      where: 'a > 0',
    },
  ]);

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  assert.deepStrictEqual((await resolveOk(dir)).model, model);
});

test('resolveWorkspace fails closed on an unknown index field', async (t) => {
  const diagnostic = await resolvePayload(t, {
    tables: [
      tablePayload({
        indexes: [{ unique: false, columns: ['a'], where: 'a > 0', bogus: true }],
      }),
    ],
    sequences: [],
  });

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.equal(diagnostic.message, 'invalid model: unknown field tables[0].indexes[0].bogus');
});

test('serializeModel round-trips every exclusion-constraint field', async (t) => {
  const model: Model = {
    tables: [
      {
        schema: 'public',
        name: 't',
        columns: [],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
        exclusionConstraints: [
          {
            name: 't_excl',
            elements: 'a WITH =, (lower(b)) WITH <>',
            accessMethod: 'gist',
            where: 'a > 0',
            deferrable: true,
            initiallyDeferred: true,
            comment: 'no overlaps',
          },
          { elements: 'c WITH =' },
        ],
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  };
  const bytes = serializeModel(model);
  const payload = JSON.parse(bytes) as {
    tables: Array<{ exclusionConstraints?: unknown[] }>;
  };
  assert.deepStrictEqual(payload.tables[0]!.exclusionConstraints, [
    {
      name: 't_excl',
      elements: 'a WITH =, (lower(b)) WITH <>',
      accessMethod: 'gist',
      where: 'a > 0',
      deferrable: true,
      initiallyDeferred: true,
      comment: 'no overlaps',
    },
    { elements: 'c WITH =' },
  ]);

  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  assert.deepStrictEqual((await resolveOk(dir)).model, model);
});

test('resolveWorkspace fails closed on an unknown exclusion-constraint field', async (t) => {
  const diagnostic = await resolvePayload(t, {
    tables: [
      tablePayload({
        exclusionConstraints: [{ elements: 'a WITH =', bogus: true }],
      }),
    ],
    sequences: [],
  });

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.equal(
    diagnostic.message,
    'invalid model: unknown field tables[0].exclusionConstraints[0].bogus',
  );
});

test('resolveWorkspace reads an old-shaped exclusion-constraint model byte-identically', async (t) => {
  const bytes = `${JSON.stringify(
    {
      tables: [tablePayload({ policies: [] })],
      sequences: [],
      views: [],
      extensions: [],
    },
    null,
    2,
  )}\n`;
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);

  const resolved = await resolveOk(dir);
  assert.equal('exclusionConstraints' in resolved.model.tables[0]!, false);
  assert.equal(serializeModel(resolved.model), bytes);
});

test('resolveWorkspace reads an old-shaped index model byte-identically', async (t) => {
  const bytes = `${JSON.stringify(
    {
      tables: [
        tablePayload({
          indexes: [{ name: 't_a_idx', unique: false, columns: ['a', 'b'] }],
          policies: [],
        }),
      ],
      sequences: [],
      views: [],
      extensions: [],
    },
    null,
    2,
  )}\n`;
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);

  const resolved = await resolveOk(dir);
  assert.deepStrictEqual(resolved.model.tables[0]!.indexes, [
    { name: 't_a_idx', unique: false, columns: ['a', 'b'] },
  ]);
  assert.equal(serializeModel(resolved.model), bytes);
});

test('resolveWorkspace reads a pre-policy workspace with an empty policies array', async (t) => {
  const model = await resolvePayloadOk(t, {
    tables: [tablePayload()],
    sequences: [],
    views: [],
    extensions: [],
  });

  assert.deepEqual(model.tables[0]?.policies, []);
  assert.equal('rowLevelSecurity' in model.tables[0], false);
});

test('serializeModel round-trips policies and row-level security in declaration order', async (t) => {
  const payload = {
    tables: [
      tablePayload({
        policies: [
          {
            name: 'select_only',
            command: 'select',
            permissive: true,
            roles: ['app'],
            using: 'id > 0',
          },
          {
            name: 'all_rows',
            command: 'all',
            permissive: false,
            roles: [],
            withCheck: 'id < 10',
          },
        ],
        rowLevelSecurity: { enabled: true, forced: true },
      }),
    ],
    sequences: [],
    views: [],
    extensions: [],
  };
  const model = await resolvePayloadOk(t, payload);
  const bytes = serializeModel(model);
  const writtenPolicies = payload.tables[0]!.policies as readonly unknown[];

  assert.deepEqual(model.tables[0]?.policies, [writtenPolicies[1], writtenPolicies[0]]);
  assert.deepEqual(model.tables[0]?.rowLevelSecurity, { enabled: true, forced: true });
  assert.equal(
    bytes,
    `${JSON.stringify(
      {
        tables: [
          tablePayload({
            policies: [writtenPolicies[1], writtenPolicies[0]],
            rowLevelSecurity: { enabled: true, forced: true },
          }),
        ],
        sequences: [],
        views: [],
        extensions: [],
      },
      null,
      2,
    )}\n`,
  );
  assert.deepEqual((await resolvePayloadOk(t, JSON.parse(bytes))).tables[0], model.tables[0]);
});

test('serializeModel sorts policies, canonicalizes PUBLIC roles, and omits both-false row-level security', async (t) => {
  const model = await resolvePayloadOk(t, {
    tables: [
      tablePayload({
        policies: [
          {
            name: 'z_last',
            command: 'delete',
            permissive: true,
            roles: ['reader', 'PUBLIC', 'reader'],
          },
          {
            name: 'a_first',
            command: 'insert',
            permissive: true,
            roles: [],
            withCheck: 'true',
          },
        ],
        rowLevelSecurity: { enabled: false, forced: false },
      }),
    ],
    sequences: [],
    views: [],
    extensions: [],
  });
  const table = model.tables[0];
  assert.ok(table, 'the table is read');

  // Reader-side normalization: PUBLIC collapses to the default empty roles, roles dedupe, and
  // an explicitly both-false row-level-security object is absent.
  assert.deepEqual(
    table.policies.map((policy) => policy.name),
    ['a_first', 'z_last'],
  );
  assert.deepEqual(table.policies[1]?.roles, []);
  assert.equal('rowLevelSecurity' in table, false);

  // A direct literal that bypasses the reader is normalized at serialize time too.
  const direct = {
    ...table,
    rowLevelSecurity: { enabled: false, forced: false },
    policies: [table.policies[1], table.policies[0]],
  } as Table;
  const bytes = serializeModel({ ...model, tables: [direct] });
  const written = JSON.parse(bytes) as {
    tables: Array<{
      rowLevelSecurity?: unknown;
      policies: Array<{ name: string; roles: string[] }>;
    }>;
  };
  const writtenTable = written.tables[0];
  assert.ok(writtenTable, 'the table is written');
  assert.equal('rowLevelSecurity' in writtenTable, false);
  assert.deepEqual(
    writtenTable.policies.map((policy) => policy.name),
    ['a_first', 'z_last'],
  );
  assert.deepEqual(writtenTable.policies[1]?.roles, []);
});

test('serializeModel collapses a PUBLIC-first mixed role list to the default roles', async (t) => {
  const model = await resolvePayloadOk(t, {
    tables: [
      tablePayload({
        policies: [
          {
            name: 'p',
            command: 'all',
            permissive: true,
            roles: ['PUBLIC', 'reader', 'admin'],
          },
        ],
      }),
    ],
    sequences: [],
    views: [],
    extensions: [],
  });

  // A PUBLIC anywhere collapses the whole list, so neither the reader nor the serializer may
  // carry the named roles forward.
  assert.deepEqual(model.tables[0]?.policies[0]?.roles, []);
  const bytes = serializeModel(model);
  const written = JSON.parse(bytes) as {
    tables: Array<{ policies: Array<{ roles: string[] }> }>;
  };
  assert.deepEqual(written.tables[0]?.policies[0]?.roles, []);
});

// ---- Workstream 1: generated columns and storage parameters in the workspace ----

/** A minimal model payload with one column, optionally carrying the new members. */
function persistencePayload(
  column: Record<string, unknown> = {},
  table: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    tables: [
      tablePayload({
        columns: [{ name: 'id', type: 'integer', notNull: false, ...column }],
        ...table,
      }),
    ],
    sequences: [],
    views: [],
    extensions: [],
  };
}

test('resolveWorkspace reads generated columns and storage parameters written literally', async (t) => {
  const model = await resolvePayloadOk(
    t,
    persistencePayload(
      {
        generated: { expression: 'id * 2', stored: true },
      },
      {
        storageParameters: {
          fillfactor: '70',
          'toast.autovacuum_enabled': 'false',
        },
      },
    ),
  );

  assert.deepEqual(model.tables[0]?.columns[0]?.generated, {
    expression: 'id * 2',
    stored: true,
  });
  assert.deepEqual(model.tables[0]?.storageParameters, {
    fillfactor: '70',
    'toast.autovacuum_enabled': 'false',
  });
});

test('a pre-slice model without generated or storageParameters reads unchanged', async (t) => {
  const model = await resolvePayloadOk(t, persistencePayload());

  assert.equal('generated' in model.tables[0]!.columns[0]!, false);
  assert.equal('storageParameters' in model.tables[0]!, false);
});

test('an absent or empty storage-parameter map reads as no options', async (t) => {
  const absent = await resolvePayloadOk(t, persistencePayload());
  const empty = await resolvePayloadOk(t, persistencePayload({}, { storageParameters: {} }));

  assert.equal('storageParameters' in absent.tables[0]!, false);
  assert.equal('storageParameters' in empty.tables[0]!, false);
  assert.equal(serializeModel(empty).includes('storageParameters'), false);
});

test('serializeModel sorts storage-parameter keys and keeps generated key order', async (t) => {
  const model = await resolvePayloadOk(
    t,
    persistencePayload(
      {
        generated: { expression: 'id * 2', stored: false },
      },
      {
        storageParameters: {
          'toast.autovacuum_enabled': 'false',
          fillfactor: '70',
          autovacuum_enabled: 'true',
        },
      },
    ),
  );
  const written = JSON.parse(serializeModel(model)) as {
    tables: Array<{
      columns: Array<Record<string, unknown>>;
      storageParameters: Record<string, string>;
    }>;
  };

  assert.deepEqual(Object.keys(written.tables[0]!.columns[0]!), [
    'name',
    'type',
    'notNull',
    'generated',
  ]);
  assert.deepEqual(written.tables[0]!.columns[0]!.generated, {
    expression: 'id * 2',
    stored: false,
  });
  assert.deepEqual(Object.keys(written.tables[0]!.storageParameters), [
    'autovacuum_enabled',
    'fillfactor',
    'toast.autovacuum_enabled',
  ]);
});

test('resolveWorkspace fails closed on generated plus DEFAULT', async (t) => {
  const diagnostic = await resolvePayload(
    t,
    persistencePayload({
      default: '0',
      generated: { expression: 'id * 2', stored: true },
    }),
  );

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.match(
    diagnostic.message,
    /tables\[0\]\.columns\[0\]\.generated is a generated column and cannot carry default/,
  );
});

test('resolveWorkspace fails closed on malformed generated and storage-parameter shapes', async (t) => {
  const unknownKey = await resolvePayload(
    t,
    persistencePayload({ generated: { expression: 'id * 2', stored: true, extra: true } }),
  );
  assert.equal(unknownKey.code, 'workspace-model-invalid');
  assert.match(unknownKey.message, /unknown field tables\[0\]\.columns\[0\]\.generated\.extra/);

  const badStored = await resolvePayload(
    t,
    persistencePayload({ generated: { expression: 'id * 2', stored: 'yes' } }),
  );
  assert.equal(badStored.code, 'workspace-model-invalid');
  assert.match(badStored.message, /tables\[0\]\.columns\[0\]\.generated\.stored is not a boolean/);

  const nonStringValue = await resolvePayload(
    t,
    persistencePayload({}, { storageParameters: { fillfactor: 70 } }),
  );
  assert.equal(nonStringValue.code, 'workspace-model-invalid');
  assert.match(
    nonStringValue.message,
    /tables\[0\]\.storageParameters\.fillfactor is not a string/,
  );

  const arrayValue = await resolvePayload(t, persistencePayload({}, { storageParameters: [] }));
  assert.equal(arrayValue.code, 'workspace-model-invalid');
  assert.match(arrayValue.message, /tables\[0\]\.storageParameters is not an object/);
});

test('writeWorkspaceModel chmods the temp before syncing and syncs before renaming (call observation)', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const preservedMode = (await stat(modelPath(dir))).mode & 0o777;
  const calls: string[] = [];
  const originalOpen = writerFs.open;
  const originalRename = writerFs.rename;
  patchWriterFs(t, {
    open: async (path, flags) => {
      calls.push(flags === 'wx' ? 'open:wx' : 'open:r');
      const handle = await originalOpen(path, flags);
      return observedHandle(handle, flags === 'wx' ? 'temp' : 'dir', calls);
    },
    rename: async (from, to) => {
      calls.push('rename');
      await originalRename(from, to);
    },
  });

  const root = await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(root, dir);
  const commitCalls = [
    'open:wx',
    'write:temp',
    `chmod:temp:${preservedMode.toString(8)}`,
    'sync:temp',
    'close:temp',
    'rename',
  ];
  const expected =
    process.platform === 'win32'
      ? commitCalls
      : [...commitCalls, 'open:r', 'sync:dir', 'close:dir'];
  assert.deepStrictEqual(calls, expected);
});

test('writeWorkspaceModel still returns success when the POSIX directory sync fails after commit (fault injection)', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);
  const calls: string[] = [];
  const originalOpen = writerFs.open;
  const originalRename = writerFs.rename;
  patchWriterFs(t, {
    // Exercise the POSIX path even on Windows: only the injected sync call is observed.
    posix: true,
    open: async (path, flags) => {
      const handle = await originalOpen(path, flags);
      if (flags === 'r' && path === marker) {
        return {
          async write(data: string): Promise<void> {
            await handle.write(data);
          },
          async chmod(mode: number): Promise<void> {
            await handle.chmod(mode);
          },
          sync: (): Promise<void> => {
            calls.push('dir-sync-failed');
            return Promise.reject(new Error('simulated directory sync failure'));
          },
          async close(): Promise<void> {
            await handle.close();
          },
        };
      }
      return handle;
    },
    rename: async (from, to) => {
      calls.push('rename');
      await originalRename(from, to);
    },
  });

  const result = await writeWorkspaceModel(dir, ROUND_TRIP_MODEL);

  assert.deepStrictEqual(result, { ok: true, root: dir });
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(ROUND_TRIP_MODEL));
  assert.deepStrictEqual(calls, ['rename', 'dir-sync-failed']);
});

test('writeWorkspaceModel reaps a temp older than 24 hours after a successful write', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);
  const stale = join(marker, `${WORKSPACE_MODEL_FILE_NAME}.stale.tmp`);
  await writeFile(stale, 'stale', 'utf8');
  await backdate(stale, 25);

  const root = await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(root, dir);
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(ROUND_TRIP_MODEL));
  await assert.rejects(lstat(stale), { code: 'ENOENT' });
});

test('writeWorkspaceModel keeps a temp newer than 24 hours after a successful write', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);
  const fresh = join(marker, `${WORKSPACE_MODEL_FILE_NAME}.fresh.tmp`);
  await writeFile(fresh, 'fresh', 'utf8');
  await backdate(fresh, 23);

  await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(await readFile(fresh, 'utf8'), 'fresh');
});

test('resolveWorkspace reads a model without reaping a stale temp', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const stale = join(dir, WORKSPACE_DIR_NAME, `${WORKSPACE_MODEL_FILE_NAME}.stale.tmp`);
  await writeFile(stale, 'stale', 'utf8');
  await backdate(stale, 25);

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, POPULATED_MODEL);
  assert.equal(await readFile(stale, 'utf8'), 'stale');
});

test('writeWorkspaceModel reaping skips symlinks and non-regular entries', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);
  const directory = join(marker, `${WORKSPACE_MODEL_FILE_NAME}.directory.tmp`);
  await mkdir(directory);
  let symlinkPath: string | undefined;
  try {
    symlinkPath = join(marker, `${WORKSPACE_MODEL_FILE_NAME}.link.tmp`);
    await symlink('no-such-target', symlinkPath);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      symlinkPath = undefined;
    } else {
      throw error;
    }
  }

  await writeOk(dir, ROUND_TRIP_MODEL);

  assert.ok((await lstat(directory)).isDirectory());
  if (symlinkPath !== undefined) assert.ok((await lstat(symlinkPath)).isSymbolicLink());
});

test('writeWorkspaceModel removes its own temp but reaps nothing when the temp sync fails', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);
  const stale = join(marker, `${WORKSPACE_MODEL_FILE_NAME}.stale.tmp`);
  await writeFile(stale, 'stale', 'utf8');
  await backdate(stale, 25);
  const originalOpen = writerFs.open;
  patchWriterFs(t, {
    open: async (path, flags) => {
      const handle = await originalOpen(path, flags);
      if (flags === 'wx') {
        return {
          async write(data: string): Promise<void> {
            await handle.write(data);
          },
          async chmod(mode: number): Promise<void> {
            await handle.chmod(mode);
          },
          sync: (): Promise<void> => Promise.reject(new Error('simulated temp sync failure')),
          async close(): Promise<void> {
            await handle.close();
          },
        };
      }
      return handle;
    },
  });

  const diagnostic = await writeFail(dir, ROUND_TRIP_MODEL);

  assert.equal(diagnostic.code, 'workspace-io');
  assert.match(diagnostic.message, /simulated temp sync failure/);
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(POPULATED_MODEL));
  assert.deepStrictEqual(await tempEntries(marker), [`${WORKSPACE_MODEL_FILE_NAME}.stale.tmp`]);
});

test('writeWorkspaceModel removes its own temp but reaps nothing when the rename fails', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const marker = join(dir, WORKSPACE_DIR_NAME);
  const stale = join(marker, `${WORKSPACE_MODEL_FILE_NAME}.stale.tmp`);
  await writeFile(stale, 'stale', 'utf8');
  await backdate(stale, 25);
  patchWriterFs(t, {
    rename: (): Promise<void> => Promise.reject(new Error('simulated rename failure')),
  });

  const diagnostic = await writeFail(dir, ROUND_TRIP_MODEL);

  assert.equal(diagnostic.code, 'workspace-io');
  assert.match(diagnostic.message, /simulated rename failure/);
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(POPULATED_MODEL));
  assert.deepStrictEqual(await tempEntries(marker), [`${WORKSPACE_MODEL_FILE_NAME}.stale.tmp`]);
});

test('writeWorkspaceModel restores a restrictive mode from the existing model before syncing', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  await chmod(modelPath(dir), 0o640);
  const calls: string[] = [];
  const originalOpen = writerFs.open;
  patchWriterFs(t, {
    open: async (path, flags) => {
      const handle = await originalOpen(path, flags);
      return observedHandle(handle, flags === 'wx' ? 'temp' : 'dir', calls);
    },
  });

  await writeOk(dir, ROUND_TRIP_MODEL);

  // Windows honors only the write bit, so the preserved mode reads back as 0666 there.
  const preserved = process.platform === 'win32' ? '666' : '640';
  assert.deepStrictEqual(
    calls.filter((call) => call.startsWith('chmod:temp:')),
    [`chmod:temp:${preserved}`],
  );
  if (process.platform !== 'win32') {
    assert.equal((await stat(modelPath(dir))).mode & 0o777, 0o640);
  }
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(ROUND_TRIP_MODEL));
});

test('writeWorkspaceModel uses the default mode and does not chmod when the model is absent', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  await rm(modelPath(dir));
  const control = join(dir, 'control.json');
  await writeFile(control, 'control', 'utf8');
  const defaultMode = (await stat(control)).mode & 0o777;
  const calls: string[] = [];
  const originalOpen = writerFs.open;
  patchWriterFs(t, {
    open: async (path, flags) => {
      const handle = await originalOpen(path, flags);
      return observedHandle(handle, flags === 'wx' ? 'temp' : 'dir', calls);
    },
  });

  await writeOk(dir, ROUND_TRIP_MODEL);

  assert.deepStrictEqual(
    calls.filter((call) => call.startsWith('chmod:')),
    [],
  );
  assert.equal((await stat(modelPath(dir))).mode & 0o777, defaultMode);
});

test('writeWorkspaceModel does not restore a mode when the model target is a directory', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  await rm(modelPath(dir));
  await mkdir(modelPath(dir));
  await writeFile(join(modelPath(dir), 'keep'), 'x', 'utf8');
  const calls: string[] = [];
  const originalOpen = writerFs.open;
  patchWriterFs(t, {
    open: async (path, flags) => {
      const handle = await originalOpen(path, flags);
      return observedHandle(handle, flags === 'wx' ? 'temp' : 'dir', calls);
    },
  });

  const diagnostic = await writeFail(dir, ROUND_TRIP_MODEL);

  assert.equal(diagnostic.code, 'workspace-io');
  assert.deepStrictEqual(
    calls.filter((call) => call.startsWith('chmod:')),
    [],
  );
  assert.equal(await readFile(join(modelPath(dir), 'keep'), 'utf8'), 'x');
});

test('writeWorkspaceModel does not restore a mode through a symlink target', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  await rm(modelPath(dir));
  const symlinkTarget = join(dir, 'target.json');
  await writeFile(symlinkTarget, 'target', 'utf8');
  await chmod(symlinkTarget, 0o600);
  try {
    await symlink(symlinkTarget, modelPath(dir));
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      t.skip('symlinks are unavailable here');
      return;
    }
    throw error;
  }
  const calls: string[] = [];
  const originalOpen = writerFs.open;
  patchWriterFs(t, {
    open: async (path, flags) => {
      const handle = await originalOpen(path, flags);
      return observedHandle(handle, flags === 'wx' ? 'temp' : 'dir', calls);
    },
  });

  await writeOk(dir, ROUND_TRIP_MODEL);

  assert.deepStrictEqual(
    calls.filter((call) => call.startsWith('chmod:')),
    [],
  );
  assert.ok(!(await lstat(modelPath(dir))).isSymbolicLink());
  assert.equal(await readFile(symlinkTarget, 'utf8'), 'target');
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(ROUND_TRIP_MODEL));
});

test('writeWorkspaceModel reports workspace-io when the target cannot be inspected', async (t) => {
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);
  const originalLstat = writerFs.lstat;
  patchWriterFs(t, {
    lstat: async (path) => {
      if (path === modelPath(dir)) throw codedError('EACCES', 'simulated lstat failure');
      return await originalLstat(path);
    },
  });

  const diagnostic = await writeFail(dir, ROUND_TRIP_MODEL);

  assert.equal(diagnostic.code, 'workspace-io');
  assert.ok(diagnostic.message.startsWith(`cannot write ${modelPath(dir)}: `));
  assert.match(diagnostic.message, /simulated lstat failure/);
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(POPULATED_MODEL));
});

test('writeWorkspaceModel replaces an existing model on Windows (rename over existing)', async (t) => {
  // CI is Linux-only (Node 24/26 plus the postgres:13/18 matrix), so this test cannot run there.
  // It pins replacement, NOT atomicity: Windows directory-entry crash safety stays unverified.
  if (process.platform !== 'win32') {
    t.skip('Windows-only: CI runs Linux only');
    return;
  }
  const dir = await fixtureDir(t);
  await initWithModel(dir, POPULATED_MODEL);

  const root = await writeOk(dir, ROUND_TRIP_MODEL);

  assert.equal(root, dir);
  assert.equal(await readFile(modelPath(dir), 'utf8'), serializeModel(ROUND_TRIP_MODEL));
});

/** A one-table model for pinning the partition and refusal-carrier round-trip. */
function partitionModel(
  partition: Table['partition'],
  partitionOf: Table['partitionOf'],
  unsupportedForms: Table['unsupportedForms'],
  partitionDetach: Table['partitionDetach'] = undefined,
): Model {
  return {
    tables: [
      {
        schema: 'public',
        name: 'events',
        columns: [{ name: 'id', type: 'bigint', notNull: true }],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
        ...(partition === undefined ? {} : { partition }),
        ...(partitionOf === undefined ? {} : { partitionOf }),
        ...(partitionDetach === undefined ? {} : { partitionDetach }),
        ...(unsupportedForms === undefined ? {} : { unsupportedForms }),
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  };
}

test('serializeModel round-trips a partition strategy and key through resolveWorkspace', async (t) => {
  for (const strategy of ['range', 'list', 'hash'] as const) {
    const model = partitionModel(
      { strategy, key: ['tenant_id', 'created_at'] },
      undefined,
      undefined,
    );
    const bytes = serializeModel(model);
    const payload = JSON.parse(bytes) as { tables: Array<{ partition?: unknown }> };
    assert.deepStrictEqual(payload.tables[0]!.partition, {
      strategy,
      key: ['tenant_id', 'created_at'],
    });
    const dir = await fixtureDir(t);
    await writeWorkspace(dir, bytes);
    assert.deepStrictEqual((await resolveOk(dir)).model, model);
  }

  const bare = partitionModel(undefined, undefined, undefined);
  const bytes = serializeModel(bare);
  assert.equal(bytes.includes('"partition"'), false);
  assert.equal(bytes.includes('"partitionOf"'), false);
  assert.equal(bytes.includes('"partitionDetach"'), false);
  assert.equal(bytes.includes('"unsupportedForms"'), false);
});

test('serializeModel round-trips every partition bound and bound-value variant', async (t) => {
  const bounds: Array<NonNullable<Table['partitionOf']>['bound']> = [
    { kind: 'default' },
    {
      kind: 'range',
      lower: [{ kind: 'literal', text: "'2026-01-01'" }, { kind: 'minvalue' }],
      upper: [{ kind: 'maxvalue' }, { kind: 'null' }],
    },
    {
      kind: 'list',
      values: [
        { kind: 'literal', text: "'a'" },
        { kind: 'minvalue' },
        { kind: 'maxvalue' },
        { kind: 'null' },
      ],
    },
    { kind: 'hash', modulus: 4, remainder: 2 },
  ];
  const parent = { schema: 'public', name: 'events_parent' };
  for (const bound of bounds) {
    const model = partitionModel(undefined, { parent, bound }, undefined);
    const bytes = serializeModel(model);
    const payload = JSON.parse(bytes) as { tables: Array<{ partitionOf?: unknown }> };
    assert.deepStrictEqual(payload.tables[0]!.partitionOf, { parent, bound });
    const dir = await fixtureDir(t);
    await writeWorkspace(dir, bytes);
    assert.deepStrictEqual((await resolveOk(dir)).model, model);
  }
});

test('serializeModel round-trips a non-transactional partitionDetach carrier', async (t) => {
  for (const mode of ['concurrently', 'finalize'] as const) {
    const detach = { parent: { schema: 'public', name: 'events' }, mode };
    const model = partitionModel(undefined, undefined, undefined, detach);
    const bytes = serializeModel(model);
    const payload = JSON.parse(bytes) as { tables: Array<{ partitionDetach?: unknown }> };
    assert.deepStrictEqual(payload.tables[0]!.partitionDetach, detach);
    const dir = await fixtureDir(t);
    await writeWorkspace(dir, bytes);
    assert.deepStrictEqual((await resolveOk(dir)).model, model);
  }
});

test('serializeModel round-trips an unsupportedForms refusal entry', async (t) => {
  const form = {
    form: 'like' as const,
    detail: 'LIKE on public.events is not supported; table imported without LIKE',
    position: { offset: 42, line: 3, column: 7 },
  };
  const model = partitionModel(undefined, undefined, [form]);
  const bytes = serializeModel(model);
  const payload = JSON.parse(bytes) as { tables: Array<{ unsupportedForms?: unknown }> };
  assert.deepStrictEqual(payload.tables[0]!.unsupportedForms, [form]);
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);
  assert.deepStrictEqual((await resolveOk(dir)).model, model);
});

test('resolveWorkspace rejects impossible hash bounds with a named JSON path', async (t) => {
  const cases: ReadonlyArray<readonly [string, unknown, string]> = [
    [
      'a zero modulus',
      { kind: 'hash', modulus: 0, remainder: 0 },
      'invalid model: tables[0].partitionOf.bound.modulus is not a positive integer',
    ],
    [
      'a remainder equal to the modulus',
      { kind: 'hash', modulus: 4, remainder: 4 },
      'invalid model: tables[0].partitionOf.bound.remainder must be less than modulus',
    ],
    [
      'a remainder above the modulus',
      { kind: 'hash', modulus: 4, remainder: 5 },
      'invalid model: tables[0].partitionOf.bound.remainder must be less than modulus',
    ],
    [
      'a negative remainder',
      { kind: 'hash', modulus: 4, remainder: -1 },
      'invalid model: tables[0].partitionOf.bound.remainder is not a non-negative integer',
    ],
  ];
  for (const [reason, bound, message] of cases) {
    const payload = {
      tables: [
        tablePayload({
          name: 'events',
          partitionOf: { parent: { schema: 'public', name: 'events_parent' }, bound },
        }),
      ],
      sequences: [],
    };
    const dir = await fixtureDir(t);
    await writeWorkspace(dir, JSON.stringify(payload));

    const diagnostic = await resolveFail(dir);

    assert.equal(diagnostic.code, 'workspace-model-invalid', reason);
    assert.equal(diagnostic.message, message, reason);
  }
});

test('resolveWorkspace rejects zero-based source positions with a named JSON path', async (t) => {
  const cases: ReadonlyArray<readonly [string, object, string]> = [
    [
      'a zero line',
      { offset: 0, line: 0, column: 1 },
      'invalid model: tables[0].unsupportedForms[0].position.line is not a positive integer',
    ],
    [
      'a zero column',
      { offset: 0, line: 1, column: 0 },
      'invalid model: tables[0].unsupportedForms[0].position.column is not a positive integer',
    ],
    [
      'a negative line',
      { offset: 0, line: -1, column: 1 },
      'invalid model: tables[0].unsupportedForms[0].position.line is not a positive integer',
    ],
  ];
  for (const [reason, position, message] of cases) {
    const payload = {
      tables: [
        tablePayload({
          name: 'events',
          unsupportedForms: [
            {
              form: 'like',
              detail: 'LIKE on public.events is not supported',
              position,
            },
          ],
        }),
      ],
      sequences: [],
    };
    const dir = await fixtureDir(t);
    await writeWorkspace(dir, JSON.stringify(payload));

    const diagnostic = await resolveFail(dir);

    assert.equal(diagnostic.code, 'workspace-model-invalid', reason);
    assert.equal(diagnostic.message, message, reason);
  }
});

/** A model with one routine, one trigger, and one rule, each exercising its optionals. */
function programmableModel(): Model {
  return {
    tables: [],
    sequences: [],
    views: [],
    extensions: [],
    routines: [
      {
        schema: 'public',
        name: 'add',
        args: ['integer', 'integer'],
        kind: 'function',
        parameters: [
          { mode: 'in', name: 'a', type: 'integer' },
          { mode: 'in', name: 'b', type: 'integer', default: '1' },
          { mode: 'out', type: 'integer' },
        ],
        body: 'select a + b',
        bodyKind: 'as',
        language: 'sql',
        volatility: 'immutable',
        strict: true,
        security: 'definer',
        parallel: 'safe',
        cost: 1,
        rows: 1,
        support: 'int4pl',
        set: { search_path: 'public' },
        window: true,
        leakproof: true,
        returnType: 'integer',
        owner: 'alice',
        privileges: [
          {
            grantee: 'PUBLIC',
            privileges: ['execute'],
            action: 'revoke',
          },
          {
            grantee: 'bob',
            privileges: ['execute'],
            action: 'grant',
          },
        ],
        comment: 'adds two integers',
        unsupportedForms: [
          {
            form: 'sql-body',
            detail: 'SQL-standard function body is not supported',
            position: { offset: 3, line: 1, column: 4 },
          },
        ],
      },
      {
        schema: 'public',
        name: 'noop',
        args: [],
        kind: 'procedure',
        body: 'select 1',
        bodyKind: 'as',
        volatility: 'volatile',
        strict: false,
        security: 'invoker',
        parallel: 'unsafe',
        replace: true,
      },
    ],
    triggers: [
      {
        table: { schema: 'public', name: 'events' },
        name: 'audit',
        timing: 'after',
        events: ['insert', 'update'],
        level: 'row',
        function: { schema: 'public', name: 'audit_fn' },
        columns: ['id'],
        when: 'new.id > 0',
        constraint: true,
        comment: 'audit trigger',
      },
    ],
    rules: [
      {
        table: { schema: 'public', name: 'events' },
        name: 'do_nothing',
        event: 'insert',
        also: true,
        where: 'true',
        comment: 'rewrite rule',
      },
    ],
  };
}

test('serializeModel round-trips routines, triggers, and rules through resolveWorkspace', async (t) => {
  const model = programmableModel();
  const bytes = serializeModel(model);
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, bytes);

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model, model);
  assert.equal(serializeModel(resolved.model), bytes);
});

test('resolveWorkspace normalizes an explicit also: false to the absent INSTEAD form', async (t) => {
  const dir = await fixtureDir(t);
  await writeWorkspace(
    dir,
    `${JSON.stringify(
      {
        tables: [],
        sequences: [],
        views: [],
        extensions: [],
        rules: [
          {
            table: { schema: 'public', name: 'events' },
            name: 'redirect',
            event: 'update',
            also: false,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model.rules, [
    { table: { schema: 'public', name: 'events' }, name: 'redirect', event: 'update' },
  ]);
  assert.equal(serializeModel(resolved.model).includes('"also"'), false);
});

test('serializeModel omits absent programmable-object arrays and keeps bare model bytes identical', () => {
  const bare: Model = { tables: [], sequences: [], views: [], extensions: [] };
  const bytes = serializeModel(bare);
  assert.equal(bytes.includes('"routines"'), false);
  assert.equal(bytes.includes('"triggers"'), false);
  assert.equal(bytes.includes('"rules"'), false);
  assert.equal(bytes, EMPTY_MODEL_BYTES);
});

test('serializeModel pins explicit revoke ordering and a replace flag only when true', () => {
  const model = programmableModel();
  const payload = JSON.parse(serializeModel(model)) as {
    routines: Array<{
      privileges: Array<{ action: string }>;
      replace?: boolean;
    }>;
  };
  assert.deepStrictEqual(
    payload.routines[0]!.privileges.map((privilege) => privilege.action),
    ['revoke', 'grant'],
  );
  assert.equal(payload.routines[1]!.replace, true);
  const noReplace = JSON.parse(
    serializeModel({
      ...model,
      routines: [{ ...model.routines![1]!, replace: false }],
    }),
  ) as { routines: Array<{ replace?: boolean }> };
  assert.equal(noReplace.routines[0]!.replace, undefined);
});

test('resolveWorkspace fails closed on a routine whose args disagree with its parameters', async (t) => {
  const payload = JSON.parse(serializeModel(programmableModel())) as Record<string, unknown>;
  (payload.routines as Array<Record<string, unknown>>)[0]!.args = [];
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, JSON.stringify(payload));

  const diagnostic = await resolveFail(dir);

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.match(
    diagnostic.message,
    /routines\[0\]\.args names 0 input types but its parameters have 2/,
  );
});

test('resolveWorkspace fails closed on args stated without parameters', async (t) => {
  const payload = JSON.parse(serializeModel(programmableModel())) as Record<string, unknown>;
  const routine = (payload.routines as Array<Record<string, unknown>>)[0]!;
  delete routine.parameters;
  routine.args = ['pg_catalog.int4'];
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, JSON.stringify(payload));

  const diagnostic = await resolveFail(dir);

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.match(
    diagnostic.message,
    /routines\[0\]\.args names 1 input types but its parameters are absent/,
  );
});

test('resolveWorkspace canonicalizes trigger events to pg_get_triggerdef order', async (t) => {
  const payload = JSON.parse(serializeModel(programmableModel())) as Record<string, unknown>;
  (payload.triggers as Array<Record<string, unknown>>)[0]!.events = ['update', 'insert'];
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, JSON.stringify(payload));

  const resolved = await resolveOk(dir);

  assert.deepStrictEqual(resolved.model.triggers?.[0]?.events, ['insert', 'update']);
});

test('resolveWorkspace fails closed on an unknown programmable-object field', async (t) => {
  const payload = JSON.parse(serializeModel(programmableModel())) as Record<string, unknown>;
  (payload.routines as Array<Record<string, unknown>>)[0]!.surprise = true;
  const dir = await fixtureDir(t);
  await writeWorkspace(dir, JSON.stringify(payload));

  const diagnostic = await resolveFail(dir);

  assert.equal(diagnostic.code, 'workspace-model-invalid');
  assert.match(diagnostic.message, /unknown field routines\[0\]\.surprise/);
});
