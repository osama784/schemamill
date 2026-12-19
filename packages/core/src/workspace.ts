import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { Identity, IdentityGeneration } from './identity.ts';
import {
  canonicalDefaultPrivileges,
  canonicalGrants,
  canonicalRoutinePrivileges,
} from './privileges.ts';
import type {
  BoundValue,
  CheckConstraint,
  Column,
  ColumnCompression,
  ColumnStorage,
  ConstraintEnforcement,
  DefaultPrivilege,
  ExclusionConstraint,
  Extension,
  ForeignKey,
  GeneratedColumn,
  Grant,
  Index,
  IndexElement,
  Model,
  PartitionBound,
  PartitionDetach,
  Policy,
  PolicyCommand,
  PrimaryKey,
  ProgrammableObjectIdentity,
  ProgrammableUnsupportedForm,
  ReferentialAction,
  Routine,
  RoutineArgument,
  RoutineBodyKind,
  RoutineParallel,
  RoutinePrivilege,
  RoutineSecurity,
  RoutineVolatility,
  RowLevelSecurity,
  Rule,
  Sequence,
  SequenceDataType,
  SequenceOwner,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UnsupportedForm,
  UniqueConstraint,
  View,
  ViewCheckOption,
  ViewDependency,
  ViewOutputColumn,
} from './model.ts';

/**
 * The workspace container on disk: the layout of a user's model and how a starting path
 * resolves to it.
 *
 * Layout (ADR 0010): a workspace root is a directory holding a hidden `.schemamill/`
 * directory, and the canonical model lives at `.schemamill/model.json` as bare model JSON —
 * no wrapper and no version field. The marker directory is tool-managed: the model is read
 * and written through this module, never hand-edited.
 *
 * Resolution is lexical — `path.resolve` then a walk to the filesystem root, with no
 * `realpath` or symlink resolution — and the nearest marker wins: a corrupt nearest root is
 * reported, never skipped over. `startPath` is required; core never consults the process's
 * working directory.
 *
 * `initWorkspace` refuses to overwrite an existing marker (the repair for a crash between
 * the marker and the model is to remove `.schemamill/` and re-run), refuses to nest a
 * workspace inside an existing one, claims the marker with an atomic `mkdir`, and then
 * writes the canonical model it is given — the empty model unless the caller supplies one.
 *
 * `serializeModel` is the public read-only projection of a model — the writer
 * (`writeWorkspaceModel`) and `initWorkspace` use it, `schemamill export` prints its bytes, and
 * tests pin them. `writeWorkspaceModel` is the only persistence path: it replaces an existing
 * workspace's model atomically, through a same-directory temp file and a rename, and never
 * creates a marker, a directory, or a workspace.
 */

/** The hidden marker directory a workspace root contains. */
export const WORKSPACE_DIR_NAME = '.schemamill';

/** The canonical model's file name inside the marker directory. */
export const WORKSPACE_MODEL_FILE_NAME = 'model.json';

/**
 * Stable machine-readable codes for workspace failures:
 * - `workspace-not-found` — the walk found no marker up to the filesystem root;
 * - `workspace-marker-invalid` — `.schemamill` exists but is not a directory;
 * - `workspace-inaccessible` — a marker's state could not be inspected;
 * - `workspace-model-missing` — a marker exists but holds no `model.json`;
 * - `workspace-model-unreadable` — the model file could not be read;
 * - `workspace-model-invalid` — the model file is not valid JSON or not a canonical model;
 * - `workspace-target-not-directory` — init's target exists but is not a directory;
 * - `workspace-already-exists` — init's target already holds a `.schemamill` marker;
 * - `workspace-inside-workspace` — init's target sits inside an existing workspace;
 * - `workspace-ancestor-inaccessible` — init's ancestor marker could not be inspected because
 *   of EACCES or EPERM;
 * - `workspace-io` — init could not create the target, the marker, or the model file, or a
 *   write could not update an existing model file.
 */
export type WorkspaceDiagnosticCode =
  | 'workspace-not-found'
  | 'workspace-marker-invalid'
  | 'workspace-inaccessible'
  | 'workspace-model-missing'
  | 'workspace-model-unreadable'
  | 'workspace-model-invalid'
  | 'workspace-target-not-directory'
  | 'workspace-already-exists'
  | 'workspace-inside-workspace'
  | 'workspace-ancestor-inaccessible'
  | 'workspace-io';

/** One workspace failure: a stable code and a factual, path-naming message. */
export interface WorkspaceDiagnostic {
  readonly code: WorkspaceDiagnosticCode;
  readonly message: string;
}

/** A resolved workspace: its root and the model read from it, or the failure. */
export type WorkspaceResolution =
  | { readonly ok: true; readonly root: string; readonly model: Model }
  | { readonly ok: false; readonly diagnostic: WorkspaceDiagnostic };

/** The outcome of `initWorkspace`: the new workspace's root, or the failure. */
export type WorkspaceInitResult =
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly diagnostic: WorkspaceDiagnostic };

/** The outcome of `writeWorkspaceModel`: the existing workspace's root, or the failure. */
export type WorkspaceWriteResult =
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly diagnostic: WorkspaceDiagnostic };

/** The walk's outcome: the nearest workspace root, or the resolution failure. */
type WorkspaceRootResult =
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly diagnostic: WorkspaceDiagnostic };

/**
 * The model `initWorkspace` writes when the caller supplies none: no tables, sequences, views,
 * or extensions.
 */
const EMPTY_MODEL: Model = { tables: [], sequences: [], views: [], extensions: [] };

/**
 * Resolves the workspace nearest `startPath` and reads its model.
 *
 * Resolution walks lexically from `startPath` to the filesystem root and the first marker
 * found wins — including a corrupt one, which is reported rather than skipped over.
 */
export async function resolveWorkspace(startPath: string): Promise<WorkspaceResolution> {
  const found = await findWorkspaceRoot(startPath);
  if (!found.ok) return found;
  return await readWorkspaceModel(found.root, join(found.root, WORKSPACE_DIR_NAME));
}

/**
 * The walk behind resolution: the workspace root nearest `startPath`, or the same failures.
 *
 * Each candidate's `.schemamill` is inspected, an absent marker moves the walk to `dirname`,
 * and the walk stops at the fixed point (`dirname(dir) === dir`) after checking the filesystem
 * root. The marker is only inspected, never read, so a corrupt or missing model does not stop
 * a caller that intends to write over it.
 */
async function findWorkspaceRoot(startPath: string): Promise<WorkspaceRootResult> {
  const start = resolve(startPath);
  let dir = start;
  for (;;) {
    const marker = join(dir, WORKSPACE_DIR_NAME);
    let stats: Stats;
    try {
      stats = await stat(marker);
    } catch (error) {
      if (isAbsent(error)) {
        const parent = dirname(dir);
        if (parent === dir) {
          return failure('workspace-not-found', `no workspace found from ${start}`);
        }
        dir = parent;
        continue;
      }
      return failure('workspace-inaccessible', `cannot access ${marker}: ${reason(error)}`);
    }
    if (!stats.isDirectory()) {
      return failure('workspace-marker-invalid', `${marker} is not a directory`);
    }
    return { ok: true, root: dir };
  }
}

/**
 * Writes `model` into the existing workspace nearest `startPath` as its canonical model,
 * replacing any previous bytes atomically.
 *
 * The writer never creates a workspace: it creates no marker, no directory, and no workspace,
 * and a start path with no marker above it fails with `workspace-not-found`. The model is
 * serialized with `serializeModel`, written to a uniquely named temp file in the marker
 * directory, and renamed over `model.json`, so a reader sees either the old or the new
 * complete file and a failed write leaves the previous model intact. An existing model that
 * is corrupt or missing is replaced — a write repairs it. Failures stay in the result union;
 * the writer never throws for an fs failure.
 */
export async function writeWorkspaceModel(
  startPath: string,
  model: Model,
): Promise<WorkspaceWriteResult> {
  const found = await findWorkspaceRoot(startPath);
  if (!found.ok) return found;
  const diagnostic = await writeModelFile(join(found.root, WORKSPACE_DIR_NAME), model);
  if (diagnostic !== null) return { ok: false, diagnostic };
  return { ok: true, root: found.root };
}

/**
 * Creates a workspace rooted at `targetPath` holding `model` as its canonical model,
 * defaulting to the empty model.
 *
 * The target is created when absent (recursively). An existing `.schemamill` refuses with a
 * repair hint, and the nearest ancestor holding a `.schemamill` directory refuses nesting —
 * a workspace containing another is allowed, since nearest-wins decides resolution. An ancestor
 * marker that cannot be inspected because of EACCES or EPERM is refused with
 * `workspace-ancestor-inaccessible` rather than treated as absent; every other inspection
 * failure in the ancestor walk remains ignored. The
 * marker is claimed with an atomic `mkdir`, so racing inits cannot both win; a crash between
 * the marker and the model leaves a marker without a model, which resolution reports as
 * `workspace-model-missing` and `init` repairs after `remove <target>/.schemamill`. A failed
 * model write removes the marker it just created before reporting.
 */
export async function initWorkspace(
  targetPath: string,
  model: Model = EMPTY_MODEL,
): Promise<WorkspaceInitResult> {
  const target = resolve(targetPath);
  const marker = join(target, WORKSPACE_DIR_NAME);

  let targetStats: Stats | undefined;
  try {
    targetStats = await stat(target);
  } catch (error) {
    if (!isAbsent(error)) {
      return failure('workspace-io', `cannot create ${target}: ${reason(error)}`);
    }
  }
  if (targetStats !== undefined && !targetStats.isDirectory()) {
    return failure('workspace-target-not-directory', `${target} is not a directory`);
  }
  if (targetStats === undefined) {
    try {
      await mkdir(target, { recursive: true });
    } catch (error) {
      return failure('workspace-io', `cannot create ${target}: ${reason(error)}`);
    }
  }

  // A marker entry — a file or a directory — is never overwritten; the hint is the
  // documented repair for the crash window between the marker and the model.
  let markerPresent = false;
  try {
    await stat(marker);
    markerPresent = true;
  } catch (error) {
    if (!isAbsent(error)) {
      return failure('workspace-io', `cannot create ${marker}: ${reason(error)}`);
    }
  }
  if (markerPresent) return alreadyExists(target, marker);

  const ancestor = await findAncestorWorkspace(target);
  if (!ancestor.ok) return ancestor;
  if (ancestor.root !== undefined) {
    return failure(
      'workspace-inside-workspace',
      `${target} is inside the workspace at ${ancestor.root}`,
    );
  }

  try {
    await mkdir(marker, { recursive: false });
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') return alreadyExists(target, marker);
    return failure('workspace-io', `cannot create ${marker}: ${reason(error)}`);
  }

  const diagnostic = await writeModelFile(marker, model);
  if (diagnostic !== null) {
    try {
      await rm(marker, { recursive: true, force: true });
    } catch {
      // Best effort: the write failure is the diagnostic worth reporting.
    }
    return { ok: false, diagnostic };
  }
  return { ok: true, root: target };
}

/**
 * `model` as the canonical model file text: entities rebuilt in their declaration order with
 * `undefined` optionals omitted, `tables`, `sequences`, `views`, and `extensions` re-sorted into
 * canonical order (schema then name for the first three, name alone for extensions, JavaScript
 * string comparison), grant and default-privilege lists re-sorted canonically, other nested arrays
 * kept as stored, two-space JSON, and a trailing newline. `views` always follows `sequences`,
 * `extensions` always follows `views`, and optional `defaultPrivileges` comes last. Deterministic:
 * one model always serializes to the same bytes.
 *
 * The public read-only projection: `schemamill export --format json` prints exactly these bytes.
 * `writeWorkspaceModel` remains the only persistence path — this function writes nothing.
 */
export function serializeModel(model: Model): string {
  const value = {
    tables: [...model.tables].sort(compareNames).map(serializeTable),
    sequences: [...model.sequences].sort(compareNames).map(serializeSequence),
    views: [...model.views].sort(compareNames).map(serializeView),
    extensions: [...model.extensions].sort(compareExtensions).map(serializeExtension),
    ...(model.defaultPrivileges === undefined
      ? {}
      : {
          defaultPrivileges: canonicalDefaultPrivileges(model.defaultPrivileges).map(
            serializeDefaultPrivilege,
          ),
        }),
    ...(model.routines === undefined
      ? {}
      : {
          routines: [...model.routines].sort(compareRoutines).map(serializeRoutine),
        }),
    ...(model.triggers === undefined
      ? {}
      : {
          triggers: [...model.triggers].sort(compareProgrammableObjects).map(serializeTrigger),
        }),
    ...(model.rules === undefined
      ? {}
      : {
          rules: [...model.rules].sort(compareProgrammableObjects).map(serializeRule),
        }),
  };
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Reads and validates `<marker>/model.json`, reporting a path-named failure. */
async function readWorkspaceModel(root: string, marker: string): Promise<WorkspaceResolution> {
  const modelPath = join(marker, WORKSPACE_MODEL_FILE_NAME);
  let text: string;
  try {
    text = await readFile(modelPath, 'utf8');
  } catch (error) {
    if (isAbsent(error)) {
      return failure('workspace-model-missing', `no model file at ${modelPath}`);
    }
    return failure('workspace-model-unreadable', `cannot read ${modelPath}: ${reason(error)}`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    return failure('workspace-model-invalid', `cannot parse ${modelPath}: ${reason(error)}`);
  }

  const parsed = parseModel(payload);
  if (!parsed.ok) {
    return failure('workspace-model-invalid', `invalid model: ${parsed.message}`);
  }
  return { ok: true, root, model: parsed.value };
}

/**
 * The operations the workspace writer performs on an open file handle. The seam's defaults
 * delegate to real `node:fs/promises` handles; tests wrap them to observe call order or inject
 * faults. `writerFs` is not re-exported as a value, and this interface is not part of the
 * package's public type surface — it is a test-only type inside this module.
 */
export interface WriterFileHandle {
  write(data: string): Promise<void>;
  chmod(mode: number): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Private filesystem seam for the workspace writer: every call goes through real
 * `node:fs/promises`, wrapped only so tests can observe order and inject faults. Keeping the
 * writer's operations behind this object avoids mocking the filesystem wholesale.
 */
export const writerFs = {
  /** Whether the host needs a post-rename directory fsync; tests may flip it. */
  posix: process.platform !== 'win32',
  /** Opens `path` with `flags` (`wx` for a new temp, `r` for the marker directory). */
  open: async (path: string, flags: 'wx' | 'r'): Promise<WriterFileHandle> => {
    const handle: FileHandle = await open(path, flags);
    return {
      write: async (data: string): Promise<void> => {
        await handle.writeFile(data);
      },
      chmod: async (mode: number): Promise<void> => {
        await handle.chmod(mode);
      },
      sync: async (): Promise<void> => {
        await handle.sync();
      },
      close: async (): Promise<void> => {
        await handle.close();
      },
    };
  },
  rename: async (from: string, to: string): Promise<void> => {
    await rename(from, to);
  },
  rm: async (path: string): Promise<void> => {
    await rm(path, { force: true });
  },
  lstat: async (path: string): Promise<Stats> => await lstat(path),
  /** Follows symlinks when inspecting an ancestor marker during init. */
  stat: async (path: string): Promise<Stats> => await stat(path),
  readdir: async (path: string): Promise<string[]> => await readdir(path),
};

/** How old a stray temp must be before a successful write reaps it. */
const STALE_TEMP_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Writes `model` as `<marker>/model.json` through a same-directory temp file and a rename,
 * returning the failure or `null`.
 *
 * The temp name is unique per call, so concurrent writers cannot clobber each other's temp
 * file (the last rename wins). The temp is opened with `wx`, written, chmodded to the target's
 * preserved mode, fsynced, closed, and only then renamed over the model: a reader sees either
 * the old or the new complete file, and a failed write removes only its temp, so the previous
 * model survives a failure. The directory sync and stale-temp reaping after the rename are
 * best effort and never turn a committed write into a failure.
 */
async function writeModelFile(marker: string, model: Model): Promise<WorkspaceDiagnostic | null> {
  const modelPath = join(marker, WORKSPACE_MODEL_FILE_NAME);
  const tempPath = join(marker, `${WORKSPACE_MODEL_FILE_NAME}.${randomUUID()}.tmp`);
  let preservedMode: number | undefined;
  try {
    // lstat, never stat: a symlink's target must not lend its mode to the replacement.
    try {
      const target = await writerFs.lstat(modelPath);
      if (target.isFile()) preservedMode = target.mode & 0o777;
    } catch (error) {
      // An absent target keeps the default mode; other inspection failures are workspace-io.
      if (!isAbsent(error)) throw error;
    }

    const handle = await writerFs.open(tempPath, 'wx');
    try {
      await handle.write(serializeModel(model));
      // Chmod before syncing so the synced inode carries the final mode.
      if (preservedMode !== undefined) await handle.chmod(preservedMode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await writerFs.rename(tempPath, modelPath);
  } catch (error) {
    try {
      await writerFs.rm(tempPath);
    } catch {
      // Best effort: the write failure is the diagnostic worth reporting.
    }
    return { code: 'workspace-io', message: `cannot write ${modelPath}: ${reason(error)}` };
  }

  // Everything below commits nothing: failure must not be reported after a successful rename.
  await syncMarkerDirectory(marker);
  await reapStaleTemps(marker);
  return null;
}

/**
 * Fsyncs the marker directory after a successful rename on POSIX, so the new directory entry
 * has a chance to survive power loss. Windows has no directory-fsync path here. Failures are
 * swallowed: the rename already committed and the result union has no post-commit error.
 */
async function syncMarkerDirectory(marker: string): Promise<void> {
  if (!writerFs.posix) return;
  try {
    const handle = await writerFs.open(marker, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best effort: the file is in place, but its directory entry may not be crash-safe.
  }
}

/**
 * Removes stale `model.json.*.tmp` regular files after a successful write; reads and failed
 * writes never reap. Age comes from lstat mtime, symlinks and non-regular entries are skipped,
 * and every failure is swallowed so an orphan never fails an already committed write.
 */
async function reapStaleTemps(marker: string): Promise<void> {
  const prefix = `${WORKSPACE_MODEL_FILE_NAME}.`;
  const suffix = '.tmp';
  let entries: string[];
  try {
    entries = await writerFs.readdir(marker);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_TEMP_AFTER_MS;
  for (const name of entries) {
    if (
      !name.startsWith(prefix) ||
      !name.endsWith(suffix) ||
      name.length <= prefix.length + suffix.length
    ) {
      continue;
    }
    const path = join(marker, name);
    try {
      const stats = await writerFs.lstat(path);
      if (!stats.isFile() || stats.mtimeMs >= cutoff) continue;
      await writerFs.rm(path);
    } catch {
      // Best effort: leave the orphan rather than fail the successful write.
    }
  }
}

/** The failure arm both workspace results share. */
function failure(
  code: WorkspaceDiagnosticCode,
  message: string,
): { readonly ok: false; readonly diagnostic: WorkspaceDiagnostic } {
  return { ok: false, diagnostic: { code, message } };
}

/** The already-exists failure, whose message names the documented repair. */
function alreadyExists(
  target: string,
  marker: string,
): { readonly ok: false; readonly diagnostic: WorkspaceDiagnostic } {
  return failure(
    'workspace-already-exists',
    `workspace already exists at ${target}: remove ${marker} to re-create it`,
  );
}

/** The ancestor walk's outcome: a marker's root, no marker, or an unreadable marker. */
type AncestorResult =
  | { readonly ok: true; readonly root: string | undefined }
  | { readonly ok: false; readonly diagnostic: WorkspaceDiagnostic };

/**
 * The nearest ancestor of `target` holding a `.schemamill` directory, or `undefined`. Only
 * ancestors are checked — a workspace may contain another — and a non-directory entry or an
 * absent marker does not block init. EACCES or EPERM on an ancestor marker stops the walk with
 * `workspace-ancestor-inaccessible`; every other inspection failure is swallowed.
 */
async function findAncestorWorkspace(target: string): Promise<AncestorResult> {
  let ancestor = dirname(target);
  for (;;) {
    const marker = join(ancestor, WORKSPACE_DIR_NAME);
    try {
      if ((await writerFs.stat(marker)).isDirectory()) return { ok: true, root: ancestor };
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'EACCES' || code === 'EPERM') {
        return failure(
          'workspace-ancestor-inaccessible',
          `cannot access ${marker}: ${reason(error)}`,
        );
      }
      // An absent marker — or any other inspection failure — does not make the target nested.
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) return { ok: true, root: undefined };
    ancestor = parent;
  }
}

/** Whether an fs failure says the path does not exist. */
function isAbsent(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** An fs failure's errno code, when the thrown value carries one. */
function errnoCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

/** The message of a thrown value, stringified when it is not an `Error`. */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Any schema-qualified name: a table, sequence, view, or identity sequence name. */
interface QualifiedName {
  readonly schema: string;
  readonly name: string;
}

/** Tables, sequences, and views in canonical order: schema, then name, plain string comparison. */
function compareNames(left: QualifiedName, right: QualifiedName): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

/** Extensions in canonical order: name alone, plain string comparison. */
function compareExtensions(left: Extension, right: Extension): number {
  return compareStrings(left.name, right.name);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Routines in canonical identity order: schema, name, then the input argument types. */
export function compareRoutines(left: Routine, right: Routine): number {
  return compareNames(left, right) || compareStringArrayValues(left.args, right.args);
}

/** Triggers and rules in canonical identity order: target table, then their own name. */
export function compareProgrammableObjects(
  left: ProgrammableObjectIdentity,
  right: ProgrammableObjectIdentity,
): number {
  return compareNames(left.table, right.table) || compareStrings(left.name, right.name);
}

/** Element-wise string-array comparison, used where arrays are already present. */
function compareStringArrayValues(left: readonly string[], right: readonly string[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const order = compareStrings(left[index]!, right[index]!);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

/**
 * Canonicalizes policy roles: `PUBLIC` anywhere collapses the whole list to the default empty
 * list, and repeated opaque names keep only their first occurrence in source order.
 */
function canonicalPolicyRoles(roles: readonly string[]): string[] {
  if (roles.includes('PUBLIC')) return [];
  const seen = new Set<string>();
  const canonical: string[] = [];
  for (const role of roles) {
    if (role === 'PUBLIC' || seen.has(role)) continue;
    seen.add(role);
    canonical.push(role);
  }
  return canonical;
}

/** Policies in canonical name order with canonical roles; callers own the returned array. */
export function canonicalPolicies(policies: readonly Policy[] | undefined): Policy[] {
  return (policies ?? [])
    .map((policy) => ({ ...policy, roles: canonicalPolicyRoles(policy.roles) }))
    .sort((left, right) => compareStrings(left.name, right.name));
}

/**
 * The row-level-security object to carry, or `undefined` for the both-false default. Direct
 * literals and copies bypass the reader, so writers and copiers share this normalization.
 */
export function canonicalRowLevelSecurity(
  value: RowLevelSecurity | undefined,
): RowLevelSecurity | undefined {
  if (value === undefined || (!value.enabled && !value.forced)) return undefined;
  return { enabled: value.enabled, forced: value.forced };
}

/** A copy of `name` with its fields in declaration order. */
function serializeName(name: QualifiedName): {
  readonly schema: string;
  readonly name: string;
} {
  return { schema: name.schema, name: name.name };
}

function serializePartition(partition: NonNullable<Table['partition']>): object {
  return { strategy: partition.strategy, key: [...partition.key] };
}

function serializeBoundValue(value: BoundValue): object {
  switch (value.kind) {
    case 'literal':
      return { kind: 'literal', text: value.text };
    case 'minvalue':
    case 'maxvalue':
    case 'null':
      return { kind: value.kind };
  }
}

function serializePartitionBound(bound: PartitionBound): object {
  switch (bound.kind) {
    case 'default':
      return { kind: 'default' };
    case 'range':
      return {
        kind: 'range',
        lower: bound.lower.map(serializeBoundValue),
        upper: bound.upper.map(serializeBoundValue),
      };
    case 'list':
      return { kind: 'list', values: bound.values.map(serializeBoundValue) };
    case 'hash':
      return { kind: 'hash', modulus: bound.modulus, remainder: bound.remainder };
  }
}

function serializePartitionOf(partitionOf: NonNullable<Table['partitionOf']>): object {
  return {
    parent: serializeName(partitionOf.parent),
    bound: serializePartitionBound(partitionOf.bound),
  };
}

function serializePartitionDetach(detach: PartitionDetach): object {
  return { parent: serializeName(detach.parent), mode: detach.mode };
}

function serializeUnsupportedForm(form: UnsupportedForm): object {
  return {
    form: form.form,
    detail: form.detail,
    position: {
      offset: form.position.offset,
      line: form.position.line,
      column: form.position.column,
    },
  };
}

function serializeTable(table: Table): object {
  const rowLevelSecurity = canonicalRowLevelSecurity(table.rowLevelSecurity);
  return {
    schema: table.schema,
    name: table.name,
    columns: table.columns.map(serializeColumn),
    ...(table.primaryKey === undefined ? {} : { primaryKey: serializeKey(table.primaryKey) }),
    foreignKeys: table.foreignKeys.map(serializeForeignKey),
    uniqueConstraints: table.uniqueConstraints.map(serializeKey),
    checkConstraints: table.checkConstraints.map(serializeCheckConstraint),
    ...(table.exclusionConstraints === undefined
      ? {}
      : { exclusionConstraints: table.exclusionConstraints.map(serializeExclusionConstraint) }),
    indexes: table.indexes.map(serializeIndex),
    policies: canonicalPolicies(table.policies).map(serializePolicy),
    ...(rowLevelSecurity === undefined ? {} : { rowLevelSecurity }),
    ...(table.persistence === undefined ? {} : { persistence: table.persistence }),
    ...canonicalStorageParameters(table.storageParameters),
    ...(table.partition === undefined ? {} : { partition: serializePartition(table.partition) }),
    ...(table.partitionOf === undefined
      ? {}
      : { partitionOf: serializePartitionOf(table.partitionOf) }),
    ...(table.partitionDetach === undefined
      ? {}
      : { partitionDetach: serializePartitionDetach(table.partitionDetach) }),
    ...(table.unsupportedForms === undefined
      ? {}
      : { unsupportedForms: table.unsupportedForms.map(serializeUnsupportedForm) }),
    ...(table.owner === undefined ? {} : { owner: table.owner }),
    ...(table.privileges === undefined
      ? {}
      : { privileges: canonicalGrants(table.privileges).map(serializeGrant) }),
    ...(table.comment === undefined ? {} : { comment: table.comment }),
  };
}

function serializePolicy(policy: Policy): object {
  return {
    name: policy.name,
    command: policy.command,
    permissive: policy.permissive,
    roles: [...policy.roles],
    ...(policy.using === undefined ? {} : { using: policy.using }),
    ...(policy.withCheck === undefined ? {} : { withCheck: policy.withCheck }),
  };
}

function serializeColumn(column: Column): object {
  return {
    name: column.name,
    type: column.type,
    notNull: column.notNull,
    ...(column.notNullName === undefined ? {} : { notNullName: column.notNullName }),
    ...(column.notNullComment === undefined ? {} : { notNullComment: column.notNullComment }),
    ...(column.default === undefined ? {} : { default: column.default }),
    ...(column.generated === undefined ? {} : { generated: serializeGenerated(column.generated) }),
    ...(column.identity === undefined ? {} : { identity: serializeIdentity(column.identity) }),
    ...(column.collation === undefined ? {} : { collation: column.collation }),
    ...(column.storage === undefined ? {} : { storage: column.storage }),
    ...(column.compression === undefined ? {} : { compression: column.compression }),
    ...(column.statisticsTarget === undefined ? {} : { statisticsTarget: column.statisticsTarget }),
    ...(column.comment === undefined ? {} : { comment: column.comment }),
  };
}

function serializeGenerated(generated: GeneratedColumn): object {
  return { expression: generated.expression, stored: generated.stored };
}

/**
 * The storage-parameter object in canonical key order, or no field at all for an absent or
 * empty map. An empty map is the absent default, so it never reaches the model bytes.
 */
function canonicalStorageParameters(
  parameters: Readonly<Record<string, string>> | undefined,
): { readonly storageParameters: Readonly<Record<string, string>> } | object {
  if (parameters === undefined || Object.keys(parameters).length === 0) return {};
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(parameters).sort(compareStrings)) sorted[key] = parameters[key]!;
  return { storageParameters: sorted };
}

function serializeIdentity(identity: Identity): object {
  return {
    generated: identity.generated,
    ...(identity.sequenceName === undefined
      ? {}
      : { sequenceName: serializeName(identity.sequenceName) }),
    increment: identity.increment,
    minValue: identity.minValue,
    maxValue: identity.maxValue,
    start: identity.start,
    cache: identity.cache,
    cycle: identity.cycle,
    ...(identity.comment === undefined ? {} : { comment: identity.comment }),
  };
}

/** A primary key or unique constraint: the shared `name?` then `columns` shape. */
function serializeKey(key: PrimaryKey | UniqueConstraint): object {
  return {
    ...(key.name === undefined ? {} : { name: key.name }),
    columns: [...key.columns],
    ...(key.deferrable === undefined ? {} : { deferrable: key.deferrable }),
    ...(key.initiallyDeferred === undefined ? {} : { initiallyDeferred: key.initiallyDeferred }),
    ...(key.comment === undefined ? {} : { comment: key.comment }),
  };
}

function serializeCheckConstraint(checkConstraint: CheckConstraint): object {
  return {
    ...(checkConstraint.name === undefined ? {} : { name: checkConstraint.name }),
    expression: checkConstraint.expression,
    ...(checkConstraint.enforcement === undefined
      ? {}
      : { enforcement: checkConstraint.enforcement }),
    ...(checkConstraint.comment === undefined ? {} : { comment: checkConstraint.comment }),
  };
}

function serializeExclusionConstraint(exclusionConstraint: ExclusionConstraint): object {
  return {
    ...(exclusionConstraint.name === undefined ? {} : { name: exclusionConstraint.name }),
    elements: exclusionConstraint.elements,
    ...(exclusionConstraint.accessMethod === undefined
      ? {}
      : { accessMethod: exclusionConstraint.accessMethod }),
    ...(exclusionConstraint.where === undefined ? {} : { where: exclusionConstraint.where }),
    ...(exclusionConstraint.deferrable === undefined
      ? {}
      : { deferrable: exclusionConstraint.deferrable }),
    ...(exclusionConstraint.initiallyDeferred === undefined
      ? {}
      : { initiallyDeferred: exclusionConstraint.initiallyDeferred }),
    ...(exclusionConstraint.comment === undefined ? {} : { comment: exclusionConstraint.comment }),
  };
}

function serializeForeignKey(foreignKey: ForeignKey): object {
  return {
    ...(foreignKey.name === undefined ? {} : { name: foreignKey.name }),
    columns: [...foreignKey.columns],
    referencedTable: serializeName(foreignKey.referencedTable),
    referencedColumns: [...foreignKey.referencedColumns],
    ...(foreignKey.onUpdate === undefined ? {} : { onUpdate: foreignKey.onUpdate }),
    ...(foreignKey.onDelete === undefined ? {} : { onDelete: foreignKey.onDelete }),
    ...(foreignKey.enforcement === undefined ? {} : { enforcement: foreignKey.enforcement }),
    ...(foreignKey.deferrable === undefined ? {} : { deferrable: foreignKey.deferrable }),
    ...(foreignKey.initiallyDeferred === undefined
      ? {}
      : { initiallyDeferred: foreignKey.initiallyDeferred }),
    ...(foreignKey.comment === undefined ? {} : { comment: foreignKey.comment }),
  };
}

function serializeIndex(index: Index): object {
  return {
    ...(index.name === undefined ? {} : { name: index.name }),
    unique: index.unique,
    columns: index.columns.map(serializeIndexElement),
    ...(index.include === undefined ? {} : { include: [...index.include] }),
    ...(index.where === undefined ? {} : { where: index.where }),
    ...(index.concurrently === undefined ? {} : { concurrently: index.concurrently }),
    ...(index.comment === undefined ? {} : { comment: index.comment }),
  };
}

/** A writable copy of an index element, so a tagged expression cannot alias the caller's model. */
function serializeIndexElement(element: IndexElement): IndexElement {
  return typeof element === 'string' ? element : { expression: element.expression };
}

function serializeSequence(sequence: Sequence): object {
  return {
    schema: sequence.schema,
    name: sequence.name,
    dataType: sequence.dataType,
    increment: sequence.increment,
    minValue: sequence.minValue,
    maxValue: sequence.maxValue,
    start: sequence.start,
    cache: sequence.cache,
    cycle: sequence.cycle,
    ...(sequence.ownedBy === undefined ? {} : { ownedBy: serializeOwner(sequence.ownedBy) }),
    ...(sequence.owner === undefined ? {} : { owner: sequence.owner }),
    ...(sequence.privileges === undefined
      ? {}
      : { privileges: canonicalGrants(sequence.privileges).map(serializeGrant) }),
    ...(sequence.comment === undefined ? {} : { comment: sequence.comment }),
  };
}

/** A grant: the marker or a copied privilege list, copied columns, then the grant option. */
function serializeGrant(grant: Grant): object {
  return {
    grantee: grant.grantee,
    privileges: grant.privileges === 'ALL' ? 'ALL' : [...grant.privileges],
    ...(grant.columns === undefined ? {} : { columns: [...grant.columns] }),
    ...(grant.grantOption === undefined ? {} : { grantOption: grant.grantOption }),
  };
}

/** A default-privilege scope: optional roles and schemas, then the action and its grants. */
function serializeDefaultPrivilege(privilege: DefaultPrivilege): object {
  return {
    ...(privilege.roles === undefined ? {} : { roles: [...privilege.roles] }),
    ...(privilege.schemas === undefined ? {} : { schemas: [...privilege.schemas] }),
    objectType: privilege.objectType,
    kind: privilege.kind,
    grants: canonicalGrants(privilege.grants).map(serializeGrant),
  };
}

function serializeOwner(owner: SequenceOwner): object {
  return { table: serializeName(owner.table), column: owner.column };
}

function serializeViewColumn(column: ViewOutputColumn): object {
  return {
    name: column.name,
    type: column.type,
    ...(column.comment === undefined ? {} : { comment: column.comment }),
  };
}

function serializeViewDependency(dependency: ViewDependency): object {
  return { kind: dependency.kind, schema: dependency.schema, name: dependency.name };
}

function serializeView(view: View): object {
  return {
    schema: view.schema,
    name: view.name,
    materialized: view.materialized,
    definition: view.definition,
    ...(view.columns === undefined || view.columns.length === 0
      ? {}
      : { columns: view.columns.map(serializeViewColumn) }),
    ...(view.dependsOn === undefined || view.dependsOn.length === 0
      ? {}
      : { dependsOn: view.dependsOn.map(serializeViewDependency) }),
    ...(view.indexes === undefined || view.indexes.length === 0
      ? {}
      : { indexes: view.indexes.map(serializeIndex) }),
    ...(view.checkOption === undefined ? {} : { checkOption: view.checkOption }),
    ...(view.comment === undefined ? {} : { comment: view.comment }),
  };
}

function serializeExtension(extension: Extension): object {
  return {
    schema: extension.schema,
    name: extension.name,
    ...(extension.comment === undefined ? {} : { comment: extension.comment }),
  };
}

/** A routine privilege: the grant fields in declaration order, then its action. */
function serializeRoutinePrivilege(privilege: RoutinePrivilege): object {
  return {
    grantee: privilege.grantee,
    privileges: privilege.privileges === 'ALL' ? 'ALL' : [...privilege.privileges],
    ...(privilege.columns === undefined ? {} : { columns: [...privilege.columns] }),
    ...(privilege.grantOption === undefined ? {} : { grantOption: privilege.grantOption }),
    action: privilege.action,
  };
}

/** One `SET` option map with its keys in declaration order and no aliasing of the input. */
function serializeSetOptions(set: Readonly<Record<string, string>>): Record<string, string> {
  return { ...set };
}

/** Source DDL forms refused by name; the programmable families share this carrier's shape. */
function serializeProgrammableUnsupportedForm(form: ProgrammableUnsupportedForm): object {
  return {
    form: form.form,
    detail: form.detail,
    position: {
      offset: form.position.offset,
      line: form.position.line,
      column: form.position.column,
    },
  };
}

/** A routine parameter descriptor in declaration order. */
function serializeRoutineArgument(argument: RoutineArgument): object {
  return {
    mode: argument.mode,
    ...(argument.name === undefined ? {} : { name: argument.name }),
    type: argument.type,
    ...(argument.default === undefined ? {} : { default: argument.default }),
  };
}

function serializeRoutine(routine: Routine): object {
  return {
    schema: routine.schema,
    name: routine.name,
    args: [...routine.args],
    kind: routine.kind,
    ...(routine.parameters === undefined
      ? {}
      : { parameters: routine.parameters.map(serializeRoutineArgument) }),
    body: routine.body,
    bodyKind: routine.bodyKind,
    ...(routine.language === undefined ? {} : { language: routine.language }),
    volatility: routine.volatility,
    strict: routine.strict,
    security: routine.security,
    parallel: routine.parallel,
    ...(routine.cost === undefined ? {} : { cost: routine.cost }),
    ...(routine.rows === undefined ? {} : { rows: routine.rows }),
    ...(routine.support === undefined ? {} : { support: routine.support }),
    ...(routine.set === undefined ? {} : { set: serializeSetOptions(routine.set) }),
    ...(routine.window === undefined ? {} : { window: routine.window }),
    ...(routine.leakproof === undefined ? {} : { leakproof: routine.leakproof }),
    ...(routine.returnType === undefined ? {} : { returnType: routine.returnType }),
    ...(routine.owner === undefined ? {} : { owner: routine.owner }),
    ...(routine.privileges === undefined
      ? {}
      : {
          privileges: canonicalRoutinePrivileges(routine.privileges).map(serializeRoutinePrivilege),
        }),
    ...(routine.comment === undefined ? {} : { comment: routine.comment }),
    ...(routine.replace === true ? { replace: true } : {}),
    ...(routine.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: routine.unsupportedForms.map(serializeProgrammableUnsupportedForm),
        }),
  };
}

function serializeTrigger(trigger: Trigger): object {
  return {
    table: serializeName(trigger.table),
    name: trigger.name,
    timing: trigger.timing,
    events: [...trigger.events],
    ...(trigger.level === undefined ? {} : { level: trigger.level }),
    function: serializeName(trigger.function),
    ...(trigger.columns === undefined ? {} : { columns: [...trigger.columns] }),
    ...(trigger.when === undefined ? {} : { when: trigger.when }),
    ...(trigger.constraint === undefined ? {} : { constraint: trigger.constraint }),
    ...(trigger.comment === undefined ? {} : { comment: trigger.comment }),
    ...(trigger.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: trigger.unsupportedForms.map(serializeProgrammableUnsupportedForm),
        }),
  };
}

function serializeRule(rule: Rule): object {
  return {
    table: serializeName(rule.table),
    name: rule.name,
    event: rule.event,
    ...(rule.also === true ? { also: true } : {}),
    ...(rule.where === undefined ? {} : { where: rule.where }),
    ...(rule.comment === undefined ? {} : { comment: rule.comment }),
    ...(rule.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: rule.unsupportedForms.map(serializeProgrammableUnsupportedForm),
        }),
  };
}

/**
 * The reader's shape check result: the rebuilt value, or the first failing path-named
 * message.
 */
type Parsed<T> = { readonly ok: true; readonly value: T } | ParseFailure;

interface ParseFailure {
  readonly ok: false;
  readonly message: string;
}

function parsed<T>(value: T): Parsed<T> {
  return { ok: true, value };
}

function invalid(message: string): ParseFailure {
  return { ok: false, message };
}

const MODEL_KEYS = [
  'tables',
  'sequences',
  'views',
  'extensions',
  'defaultPrivileges',
  'routines',
  'triggers',
  'rules',
] as const;
const TABLE_KEYS = [
  'schema',
  'name',
  'columns',
  'primaryKey',
  'foreignKeys',
  'uniqueConstraints',
  'checkConstraints',
  'exclusionConstraints',
  'indexes',
  'policies',
  'rowLevelSecurity',
  'persistence',
  'storageParameters',
  'partition',
  'partitionOf',
  'partitionDetach',
  'unsupportedForms',
  'owner',
  'privileges',
  'comment',
] as const;
const POLICY_KEYS = ['name', 'command', 'permissive', 'roles', 'using', 'withCheck'] as const;
const ROW_LEVEL_SECURITY_KEYS = ['enabled', 'forced'] as const;
const GRANT_KEYS = ['grantee', 'privileges', 'columns', 'grantOption'] as const;
const ROUTINE_PRIVILEGE_KEYS = [
  'grantee',
  'privileges',
  'columns',
  'grantOption',
  'action',
] as const;
const ROUTINE_KEYS = [
  'schema',
  'name',
  'args',
  'kind',
  'parameters',
  'body',
  'bodyKind',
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
  'comment',
  'replace',
  'unsupportedForms',
] as const;
const ROUTINE_ARGUMENT_KEYS = ['mode', 'name', 'type', 'default'] as const;
const TRIGGER_KEYS = [
  'table',
  'name',
  'timing',
  'events',
  'level',
  'function',
  'columns',
  'when',
  'constraint',
  'comment',
  'unsupportedForms',
] as const;
const RULE_KEYS = [
  'table',
  'name',
  'event',
  'also',
  'where',
  'comment',
  'unsupportedForms',
] as const;
const DEFAULT_PRIVILEGE_KEYS = ['roles', 'schemas', 'objectType', 'kind', 'grants'] as const;
const COLUMN_KEYS = [
  'name',
  'type',
  'notNull',
  'notNullName',
  'notNullComment',
  'default',
  'generated',
  'identity',
  'collation',
  'storage',
  'compression',
  'statisticsTarget',
  'comment',
] as const;
const GENERATED_KEYS = ['expression', 'stored'] as const;
const PARTITION_KEYS = ['strategy', 'key'] as const;
const PARTITION_OF_KEYS = ['parent', 'bound'] as const;
const PARTITION_DETACH_KEYS = ['parent', 'mode'] as const;
const BOUND_VALUE_UNION_KEYS = ['kind', 'text'] as const;
const BOUND_VALUE_MARKER_KEYS = ['kind'] as const;
const PARTITION_BOUND_UNION_KEYS = [
  'kind',
  'lower',
  'upper',
  'values',
  'modulus',
  'remainder',
] as const;
const PARTITION_BOUND_DEFAULT_KEYS = ['kind'] as const;
const PARTITION_BOUND_RANGE_KEYS = ['kind', 'lower', 'upper'] as const;
const PARTITION_BOUND_LIST_KEYS = ['kind', 'values'] as const;
const PARTITION_BOUND_HASH_KEYS = ['kind', 'modulus', 'remainder'] as const;
const UNSUPPORTED_FORM_KEYS = ['form', 'detail', 'position'] as const;
const SOURCE_POSITION_KEYS = ['offset', 'line', 'column'] as const;
const IDENTITY_KEYS = [
  'generated',
  'sequenceName',
  'increment',
  'minValue',
  'maxValue',
  'start',
  'cache',
  'cycle',
  'comment',
] as const;
const KEY_KEYS = ['name', 'columns', 'deferrable', 'initiallyDeferred', 'comment'] as const;
const CHECK_CONSTRAINT_KEYS = ['name', 'expression', 'enforcement', 'comment'] as const;
const EXCLUSION_CONSTRAINT_KEYS = [
  'name',
  'elements',
  'accessMethod',
  'where',
  'deferrable',
  'initiallyDeferred',
  'comment',
] as const;
const FOREIGN_KEY_KEYS = [
  'name',
  'columns',
  'referencedTable',
  'referencedColumns',
  'onUpdate',
  'onDelete',
  'enforcement',
  'deferrable',
  'initiallyDeferred',
  'comment',
] as const;
const INDEX_KEYS = [
  'name',
  'unique',
  'columns',
  'include',
  'where',
  'concurrently',
  'comment',
] as const;
const EXPRESSION_KEYS = ['expression'] as const;
const SEQUENCE_KEYS = [
  'schema',
  'name',
  'dataType',
  'increment',
  'minValue',
  'maxValue',
  'start',
  'cache',
  'cycle',
  'ownedBy',
  'owner',
  'privileges',
  'comment',
] as const;
const OWNER_KEYS = ['table', 'column'] as const;
const VIEW_KEYS = [
  'schema',
  'name',
  'materialized',
  'definition',
  'columns',
  'dependsOn',
  'indexes',
  'checkOption',
  'comment',
] as const;
const VIEW_COLUMN_KEYS = ['name', 'type', 'comment'] as const;
const VIEW_DEPENDENCY_KEYS = ['kind', 'schema', 'name'] as const;
const EXTENSION_KEYS = ['schema', 'name', 'comment'] as const;
const NAME_KEYS = ['schema', 'name'] as const;

const REFERENTIAL_ACTIONS: readonly ReferentialAction[] = [
  'RESTRICT',
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
];
const CONSTRAINT_ENFORCEMENTS: readonly ConstraintEnforcement[] = ['not-valid', 'not-enforced'];
const SEQUENCE_DATA_TYPES: readonly SequenceDataType[] = ['smallint', 'integer', 'bigint'];
const IDENTITY_GENERATIONS: readonly IdentityGeneration[] = ['always', 'by default'];
const TABLE_PERSISTENCES: readonly TablePersistence[] = ['unlogged'];
const PARTITION_STRATEGIES: readonly NonNullable<Table['partition']>['strategy'][] = [
  'range',
  'list',
  'hash',
];
const BOUND_VALUE_KINDS: readonly BoundValue['kind'][] = [
  'literal',
  'minvalue',
  'maxvalue',
  'null',
];
const PARTITION_BOUND_KINDS: readonly PartitionBound['kind'][] = [
  'default',
  'range',
  'list',
  'hash',
];
const PARTITION_DETACH_MODES: readonly PartitionDetach['mode'][] = ['concurrently', 'finalize'];
const UNSUPPORTED_FORM_FORMS: readonly UnsupportedForm['form'][] = [
  'like',
  'inherits',
  'alter-partition-by',
];
const VIEW_CHECK_OPTIONS: readonly ViewCheckOption[] = ['local', 'cascaded'];
const VIEW_DEPENDENCY_KINDS: readonly ViewDependency['kind'][] = ['view', 'relation'];
const COLUMN_STORAGES: readonly ColumnStorage[] = ['plain', 'external', 'extended', 'main'];
const COLUMN_COMPRESSIONS: readonly ColumnCompression[] = ['pglz', 'lz4'];
const DEFAULT_PRIVILEGE_OBJECT_TYPES: readonly DefaultPrivilege['objectType'][] = [
  'table',
  'sequence',
];
const DEFAULT_PRIVILEGE_KINDS: readonly DefaultPrivilege['kind'][] = ['grant', 'revoke'];
const ROUTINE_KINDS: readonly Routine['kind'][] = ['function', 'procedure'];
const ROUTINE_BODY_KINDS: readonly RoutineBodyKind[] = ['as'];
const ROUTINE_VOLATILITIES: readonly RoutineVolatility[] = ['volatile', 'stable', 'immutable'];
const ROUTINE_SECURITIES: readonly RoutineSecurity[] = ['invoker', 'definer'];
const ROUTINE_PARALLELS: readonly RoutineParallel[] = ['unsafe', 'restricted', 'safe'];
const ROUTINE_ARGUMENT_MODES: readonly RoutineArgument['mode'][] = [
  'in',
  'inout',
  'out',
  'variadic',
  'table',
];
const ROUTINE_PRIVILEGE_ACTIONS: readonly RoutinePrivilege['action'][] = ['grant', 'revoke'];
const TRIGGER_TIMINGS: readonly Trigger['timing'][] = ['before', 'after', 'instead of'];
/** The trigger events, in `pg_get_triggerdef`'s order, which is how the model stores them. */
const TRIGGER_EVENTS: readonly Trigger['events'][number][] = [
  'insert',
  'delete',
  'update',
  'truncate',
];
const TRIGGER_LEVELS: readonly NonNullable<Trigger['level']>[] = ['row', 'statement'];
const RULE_EVENTS: readonly Rule['event'][] = ['select', 'insert', 'update', 'delete'];

/** Canonical integer string form: optional minus, no leading zeros, `-0` excluded. */
const CANONICAL_INTEGER = /^(0|-?[1-9][0-9]*)$/;

/** Positive canonical integer string form, for `cache`. */
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

/**
 * Validates a parsed payload against the canonical model, rebuilds it by picking known
 * fields, and fails closed on unknown keys at every level. The first failure wins, named by
 * its JSON path (e.g. `tables[2].columns[0].type`).
 */
function parseModel(value: unknown): Parsed<Model> {
  return parseObject(value, '', MODEL_KEYS, (object) => {
    const tables = parseArrayOf(object.tables, 'tables', parseTable);
    if (!tables.ok) return tables;
    const sequences = parseArrayOf(object.sequences, 'sequences', parseSequence);
    if (!sequences.ok) return sequences;
    // Older model files have no views section: an absent `views` is no views, while an explicit
    // `null` or non-array still fails closed.
    const views =
      object.views === undefined
        ? parsed<View[]>([])
        : parseArrayOf(object.views, 'views', parseView);
    if (!views.ok) return views;
    // Older model files have no extensions section either: absent means none, while an explicit
    // `null` or non-array still fails closed.
    const extensions =
      object.extensions === undefined
        ? parsed<Extension[]>([])
        : parseArrayOf(object.extensions, 'extensions', parseExtension);
    if (!extensions.ok) return extensions;
    const defaultPrivileges = parseOptional(
      object.defaultPrivileges,
      fieldPath('', 'defaultPrivileges'),
      (value, at) => parseArrayOf(value, at, parseDefaultPrivilege),
    );
    if (!defaultPrivileges.ok) return defaultPrivileges;
    const routines = parseOptional(object.routines, fieldPath('', 'routines'), (value, at) =>
      parseArrayOf(value, at, parseRoutine),
    );
    if (!routines.ok) return routines;
    const triggers = parseOptional(object.triggers, fieldPath('', 'triggers'), (value, at) =>
      parseArrayOf(value, at, parseTrigger),
    );
    if (!triggers.ok) return triggers;
    const rules = parseOptional(object.rules, fieldPath('', 'rules'), (value, at) =>
      parseArrayOf(value, at, parseRule),
    );
    if (!rules.ok) return rules;
    return parsed({
      tables: tables.value,
      sequences: sequences.value,
      views: views.value,
      extensions: extensions.value,
      ...(defaultPrivileges.value === undefined
        ? {}
        : { defaultPrivileges: canonicalDefaultPrivileges(defaultPrivileges.value) }),
      ...(routines.value === undefined ? {} : { routines: routines.value }),
      ...(triggers.value === undefined ? {} : { triggers: triggers.value }),
      ...(rules.value === undefined ? {} : { rules: rules.value }),
    });
  });
}

/**
 * Checks `value` is an object, rejects unknown keys, and hands the object to `parse`. The
 * empty `path` is the model itself, named as `the model` when it is not an object.
 */
function parseObject<T>(
  value: unknown,
  path: string,
  keys: readonly string[],
  parse: (object: Record<string, unknown>, path: string) => Parsed<T>,
): Parsed<T> {
  if (!isRecord(value)) return invalid(`${subject(path)} is not an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) return invalid(`unknown field ${fieldPath(path, key)}`);
  }
  return parse(value, path);
}

function parseArrayOf<T>(
  value: unknown,
  path: string,
  parseElement: (value: unknown, path: string) => Parsed<T>,
): Parsed<T[]> {
  if (!Array.isArray(value)) return invalid(`${path} is not an array`);
  const elements: T[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const element = parseElement(value[index], `${path}[${index}]`);
    if (!element.ok) return element;
    elements.push(element.value);
  }
  return parsed(elements);
}

function parseString(value: unknown, path: string): Parsed<string> {
  if (typeof value !== 'string') return invalid(`${path} is not a string`);
  return parsed(value);
}

/** A non-empty string; every field using this parser rejects an empty value. */
function parseNonEmptyString(value: unknown, path: string): Parsed<string> {
  const string = parseString(value, path);
  if (!string.ok) return string;
  if (string.value === '') return invalid(`${path} is not a non-empty string`);
  return string;
}

/** An entity comment: non-empty, and never carrying a NUL PostgreSQL text cannot hold. */
function parseComment(value: unknown, path: string): Parsed<string> {
  const string = parseNonEmptyString(value, path);
  if (!string.ok) return string;
  if (string.value.includes('\u0000')) {
    return invalid(`${path} must not contain a NUL character`);
  }
  return string;
}

function parseBoolean(value: unknown, path: string): Parsed<boolean> {
  if (typeof value !== 'boolean') return invalid(`${path} is not a boolean`);
  return parsed(value);
}

function parseStringArray(
  value: unknown,
  path: string,
  parse: (value: unknown, path: string) => Parsed<string> = parseString,
): Parsed<string[]> {
  return parseArrayOf(value, path, parse);
}

/**
 * A non-empty list of strings. `parseArrayOf` runs first so a non-array still reports
 * `is not an array`; only a successfully parsed empty list is rejected here. The default
 * element parser keeps empty strings out of the list.
 */
function parseNonEmptyStringArray(
  value: unknown,
  path: string,
  parse: (value: unknown, path: string) => Parsed<string> = parseNonEmptyString,
): Parsed<string[]> {
  const array = parseArrayOf(value, path, parse);
  if (!array.ok) return array;
  if (array.value.length === 0) return invalid(`${path} is not a non-empty list`);
  return array;
}

/**
 * One index element: a plain column name, or a `{"expression": ...}` object carrying opaque
 * whitespace-normalized expression text. Any other object — including one with an extra key —
 * fails closed, so a new binary cannot invent a shape an older reader would silently drop.
 */
function parseIndexElement(value: unknown, path: string): Parsed<IndexElement> {
  if (typeof value === 'string') return parseNonEmptyString(value, path);
  return parseObject(value, path, EXPRESSION_KEYS, (object) => {
    const expression = parseNonEmptyString(object.expression, fieldPath(path, 'expression'));
    return expression.ok ? parsed({ expression: expression.value }) : expression;
  });
}

/** An exact 64-bit integer in canonical decimal form. */
function parseInteger(value: unknown, path: string): Parsed<string> {
  const string = parseString(value, path);
  if (!string.ok) return string;
  if (!CANONICAL_INTEGER.test(string.value)) {
    return invalid(`${path} is not a canonical integer string`);
  }
  return string;
}

/** A positive exact integer in canonical decimal form, for `cache`. */
function parsePositiveInteger(value: unknown, path: string): Parsed<string> {
  const string = parseString(value, path);
  if (!string.ok) return string;
  if (!POSITIVE_INTEGER.test(string.value)) {
    return invalid(`${path} is not a positive canonical integer string`);
  }
  return string;
}

function parseEnum<T extends string>(
  value: unknown,
  path: string,
  members: readonly T[],
  label: string,
): Parsed<T> {
  const string = parseString(value, path);
  if (!string.ok) return string;
  for (const member of members) {
    if (member === string.value) return parsed(member);
  }
  return invalid(`${path} is not a valid ${label}`);
}

function parseOptional<T>(
  value: unknown,
  path: string,
  parse: (value: unknown, path: string) => Parsed<T>,
): Parsed<T | undefined> {
  if (value === undefined) return parsed(undefined);
  return parse(value, path);
}

const POLICY_COMMANDS: readonly PolicyCommand[] = ['all', 'select', 'insert', 'update', 'delete'];

/** One row-level-access policy. Missing `policies` on a table is synthesized as empty. */
function parsePolicy(value: unknown, path: string): Parsed<Policy> {
  return parseObject(value, path, POLICY_KEYS, (object) => {
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const command = parseEnum(
      object.command,
      fieldPath(path, 'command'),
      POLICY_COMMANDS,
      'policy command',
    );
    if (!command.ok) return command;
    const permissive = parseBoolean(object.permissive, fieldPath(path, 'permissive'));
    if (!permissive.ok) return permissive;
    const roles = parseStringArray(object.roles, fieldPath(path, 'roles'), parseNonEmptyString);
    if (!roles.ok) return roles;
    const using = parseOptional(object.using, fieldPath(path, 'using'), parseNonEmptyString);
    if (!using.ok) return using;
    const withCheck = parseOptional(
      object.withCheck,
      fieldPath(path, 'withCheck'),
      parseNonEmptyString,
    );
    if (!withCheck.ok) return withCheck;
    return parsed({
      name: name.value,
      command: command.value,
      permissive: permissive.value,
      roles: canonicalPolicyRoles(roles.value),
      ...(using.value === undefined ? {} : { using: using.value }),
      ...(withCheck.value === undefined ? {} : { withCheck: withCheck.value }),
    });
  });
}

/** The explicit-only row-level-security flags, with both false normalized to absent. */
function parseRowLevelSecurity(value: unknown, path: string): Parsed<RowLevelSecurity | undefined> {
  const result = parseObject(value, path, ROW_LEVEL_SECURITY_KEYS, (object) => {
    const enabled = parseBoolean(object.enabled, fieldPath(path, 'enabled'));
    if (!enabled.ok) return enabled;
    const forced = parseBoolean(object.forced, fieldPath(path, 'forced'));
    if (!forced.ok) return forced;
    return parsed({ enabled: enabled.value, forced: forced.value });
  });
  return result.ok ? parsed(canonicalRowLevelSecurity(result.value)) : result;
}

function parseTable(value: unknown, path: string): Parsed<Table> {
  return parseObject(value, path, TABLE_KEYS, (object) => {
    const schema = parseNonEmptyString(object.schema, fieldPath(path, 'schema'));
    if (!schema.ok) return schema;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const columns = parseArrayOf(object.columns, fieldPath(path, 'columns'), parseColumn);
    if (!columns.ok) return columns;
    const primaryKey = parseOptional(object.primaryKey, fieldPath(path, 'primaryKey'), parseKey);
    if (!primaryKey.ok) return primaryKey;
    const foreignKeys = parseArrayOf(
      object.foreignKeys,
      fieldPath(path, 'foreignKeys'),
      parseForeignKey,
    );
    if (!foreignKeys.ok) return foreignKeys;
    const uniqueConstraints = parseArrayOf(
      object.uniqueConstraints,
      fieldPath(path, 'uniqueConstraints'),
      parseKey,
    );
    if (!uniqueConstraints.ok) return uniqueConstraints;
    const checkConstraints = parseArrayOf(
      object.checkConstraints,
      fieldPath(path, 'checkConstraints'),
      parseCheckConstraint,
    );
    if (!checkConstraints.ok) return checkConstraints;
    const exclusionConstraints = parseOptional(
      object.exclusionConstraints,
      fieldPath(path, 'exclusionConstraints'),
      (value, at) => parseArrayOf(value, at, parseExclusionConstraint),
    );
    if (!exclusionConstraints.ok) return exclusionConstraints;
    const indexes = parseArrayOf(object.indexes, fieldPath(path, 'indexes'), parseIndex);
    if (!indexes.ok) return indexes;
    const policies =
      object.policies === undefined
        ? parsed<Policy[]>([])
        : parseArrayOf(object.policies, fieldPath(path, 'policies'), parsePolicy);
    if (!policies.ok) return policies;
    const rowLevelSecurity = parseOptional(
      object.rowLevelSecurity,
      fieldPath(path, 'rowLevelSecurity'),
      parseRowLevelSecurity,
    );
    if (!rowLevelSecurity.ok) return rowLevelSecurity;
    const persistence = parseOptional(
      object.persistence,
      fieldPath(path, 'persistence'),
      parseTablePersistence,
    );
    if (!persistence.ok) return persistence;
    const storageParameters = parseOptional(
      object.storageParameters,
      fieldPath(path, 'storageParameters'),
      parseStorageParameters,
    );
    if (!storageParameters.ok) return storageParameters;
    const partition = parseOptional(object.partition, fieldPath(path, 'partition'), parsePartition);
    if (!partition.ok) return partition;
    const partitionOf = parseOptional(
      object.partitionOf,
      fieldPath(path, 'partitionOf'),
      parsePartitionOf,
    );
    if (!partitionOf.ok) return partitionOf;
    const partitionDetach = parseOptional(
      object.partitionDetach,
      fieldPath(path, 'partitionDetach'),
      parsePartitionDetach,
    );
    if (!partitionDetach.ok) return partitionDetach;
    const unsupportedForms = parseOptional(
      object.unsupportedForms,
      fieldPath(path, 'unsupportedForms'),
      (value, at) => parseArrayOf(value, at, parseUnsupportedForm),
    );
    if (!unsupportedForms.ok) return unsupportedForms;
    const owner = parseOptional(object.owner, fieldPath(path, 'owner'), parseNonEmptyString);
    if (!owner.ok) return owner;
    const privileges = parseOptional(
      object.privileges,
      fieldPath(path, 'privileges'),
      (value, at) => parseArrayOf(value, at, parseGrant),
    );
    if (!privileges.ok) return privileges;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      schema: schema.value,
      name: name.value,
      columns: columns.value,
      ...(primaryKey.value === undefined ? {} : { primaryKey: primaryKey.value }),
      foreignKeys: foreignKeys.value,
      uniqueConstraints: uniqueConstraints.value,
      checkConstraints: checkConstraints.value,
      ...(exclusionConstraints.value === undefined
        ? {}
        : { exclusionConstraints: exclusionConstraints.value }),
      indexes: indexes.value,
      policies: canonicalPolicies(policies.value),
      ...(rowLevelSecurity.value === undefined ? {} : { rowLevelSecurity: rowLevelSecurity.value }),
      ...(persistence.value === undefined ? {} : { persistence: persistence.value }),
      ...(storageParameters.value === undefined || Object.keys(storageParameters.value).length === 0
        ? {}
        : { storageParameters: storageParameters.value }),
      ...(partition.value === undefined ? {} : { partition: partition.value }),
      ...(partitionOf.value === undefined ? {} : { partitionOf: partitionOf.value }),
      ...(partitionDetach.value === undefined ? {} : { partitionDetach: partitionDetach.value }),
      ...(unsupportedForms.value === undefined ? {} : { unsupportedForms: unsupportedForms.value }),
      ...(owner.value === undefined ? {} : { owner: owner.value }),
      ...(privileges.value === undefined ? {} : { privileges: canonicalGrants(privileges.value) }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

/**
 * One grant: `ALL` is the marker the source used when it omitted the privilege list, and an
 * explicit list is kept as written. The two spellings stay distinct — `ALL` is never expanded and
 * a complete-looking list is never collapsed into it.
 */
function parseGrant(value: unknown, path: string): Parsed<Grant> {
  return parseObject(value, path, GRANT_KEYS, (object) => {
    const grantee = parseNonEmptyString(object.grantee, fieldPath(path, 'grantee'));
    if (!grantee.ok) return grantee;
    const privileges =
      object.privileges === 'ALL'
        ? parsed<Grant['privileges']>('ALL')
        : parseNonEmptyStringArray(object.privileges, fieldPath(path, 'privileges'));
    if (!privileges.ok) return privileges;
    const columns = parseOptional(object.columns, fieldPath(path, 'columns'), (value, at) =>
      parseNonEmptyStringArray(value, at),
    );
    if (!columns.ok) return columns;
    const grantOption = parseOptional(
      object.grantOption,
      fieldPath(path, 'grantOption'),
      parseBoolean,
    );
    if (!grantOption.ok) return grantOption;
    return parsed({
      grantee: grantee.value,
      privileges: privileges.value,
      ...(columns.value === undefined ? {} : { columns: columns.value }),
      ...(grantOption.value === undefined ? {} : { grantOption: grantOption.value }),
    });
  });
}

/** One default-privilege scope. An empty scope or grant list is not a statement and fails closed. */
function parseDefaultPrivilege(value: unknown, path: string): Parsed<DefaultPrivilege> {
  return parseObject(value, path, DEFAULT_PRIVILEGE_KEYS, (object) => {
    const roles = parseOptional(object.roles, fieldPath(path, 'roles'), (value, at) =>
      parseNonEmptyStringArray(value, at),
    );
    if (!roles.ok) return roles;
    const schemas = parseOptional(object.schemas, fieldPath(path, 'schemas'), (value, at) =>
      parseNonEmptyStringArray(value, at),
    );
    if (!schemas.ok) return schemas;
    const objectType = parseEnum(
      object.objectType,
      fieldPath(path, 'objectType'),
      DEFAULT_PRIVILEGE_OBJECT_TYPES,
      'default privilege object type',
    );
    if (!objectType.ok) return objectType;
    const kind = parseEnum(
      object.kind,
      fieldPath(path, 'kind'),
      DEFAULT_PRIVILEGE_KINDS,
      'default privilege kind',
    );
    if (!kind.ok) return kind;
    const grants = parseArrayOf(object.grants, fieldPath(path, 'grants'), parseGrant);
    if (!grants.ok) return grants;
    if (grants.value.length === 0)
      return invalid(`${fieldPath(path, 'grants')} is not a non-empty list`);
    return parsed({
      ...(roles.value === undefined ? {} : { roles: roles.value }),
      ...(schemas.value === undefined ? {} : { schemas: schemas.value }),
      objectType: objectType.value,
      kind: kind.value,
      grants: canonicalGrants(grants.value),
    });
  });
}

function parseColumn(value: unknown, path: string): Parsed<Column> {
  return parseObject(value, path, COLUMN_KEYS, (object) => {
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const type = parseNonEmptyString(object.type, fieldPath(path, 'type'));
    if (!type.ok) return type;
    const notNull = parseBoolean(object.notNull, fieldPath(path, 'notNull'));
    if (!notNull.ok) return notNull;
    const notNullName = parseOptional(
      object.notNullName,
      fieldPath(path, 'notNullName'),
      parseNonEmptyString,
    );
    if (!notNullName.ok) return notNullName;
    if (notNullName.value !== undefined && notNull.value !== true) {
      return invalid(`${fieldPath(path, 'notNullName')} is only valid on a NOT NULL column`);
    }
    const notNullComment = parseOptional(
      object.notNullComment,
      fieldPath(path, 'notNullComment'),
      parseComment,
    );
    if (!notNullComment.ok) return notNullComment;
    if (notNullComment.value !== undefined && notNull.value !== true) {
      return invalid(`${fieldPath(path, 'notNullComment')} is only valid on a NOT NULL column`);
    }
    const defaultValue = parseOptional(
      object.default,
      fieldPath(path, 'default'),
      parseNonEmptyString,
    );
    if (!defaultValue.ok) return defaultValue;
    const generated = parseOptional(object.generated, fieldPath(path, 'generated'), parseGenerated);
    if (!generated.ok) return generated;
    // PostgreSQL forbids the combination, so a reader never accepts a file carrying both.
    if (generated.value !== undefined && defaultValue.value !== undefined) {
      return invalid(
        `${fieldPath(path, 'generated')} is a generated column and cannot carry default`,
      );
    }
    const identity = parseOptional(object.identity, fieldPath(path, 'identity'), parseIdentity);
    if (!identity.ok) return identity;
    const collation = parseOptional(
      object.collation,
      fieldPath(path, 'collation'),
      parseNonEmptyString,
    );
    if (!collation.ok) return collation;
    const storage = parseOptional(object.storage, fieldPath(path, 'storage'), parseColumnStorage);
    if (!storage.ok) return storage;
    const compression = parseOptional(
      object.compression,
      fieldPath(path, 'compression'),
      parseColumnCompression,
    );
    if (!compression.ok) return compression;
    const statisticsTarget = parseOptional(
      object.statisticsTarget,
      fieldPath(path, 'statisticsTarget'),
      parseStatisticsTarget,
    );
    if (!statisticsTarget.ok) return statisticsTarget;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      name: name.value,
      type: type.value,
      notNull: notNull.value,
      ...(notNullName.value === undefined ? {} : { notNullName: notNullName.value }),
      ...(notNullComment.value === undefined ? {} : { notNullComment: notNullComment.value }),
      ...(defaultValue.value === undefined ? {} : { default: defaultValue.value }),
      ...(generated.value === undefined ? {} : { generated: generated.value }),
      ...(identity.value === undefined ? {} : { identity: identity.value }),
      ...(collation.value === undefined ? {} : { collation: collation.value }),
      ...(storage.value === undefined ? {} : { storage: storage.value }),
      ...(compression.value === undefined ? {} : { compression: compression.value }),
      ...(statisticsTarget.value === undefined ? {} : { statisticsTarget: statisticsTarget.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

/** Fail-closed parsers for the attribute and persistence unions. */
function parseTablePersistence(value: unknown, path: string): Parsed<TablePersistence> {
  return parseEnum(value, path, TABLE_PERSISTENCES, 'table persistence');
}

function parseColumnStorage(value: unknown, path: string): Parsed<ColumnStorage> {
  return parseEnum(value, path, COLUMN_STORAGES, 'column storage');
}

function parseColumnCompression(value: unknown, path: string): Parsed<ColumnCompression> {
  return parseEnum(value, path, COLUMN_COMPRESSIONS, 'column compression');
}

/** A non-negative safe integer, for source offsets and hash bound remainders. */
function parseNonNegativeInteger(value: unknown, path: string): Parsed<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return invalid(`${path} is not a non-negative integer`);
  }
  return parsed(value);
}

/** A positive safe integer, for source lines and columns and hash bound moduli. */
function parsePositiveSafeInteger(value: unknown, path: string): Parsed<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return invalid(`${path} is not a positive integer`);
  }
  return parsed(value);
}

/** A `PARTITION BY` descriptor: strategy and opaque key column names. */
function parsePartition(value: unknown, path: string): Parsed<NonNullable<Table['partition']>> {
  return parseObject(value, path, PARTITION_KEYS, (object) => {
    const strategy = parseEnum(
      object.strategy,
      fieldPath(path, 'strategy'),
      PARTITION_STRATEGIES,
      'partition strategy',
    );
    if (!strategy.ok) return strategy;
    const key = parseArrayOf(object.key, fieldPath(path, 'key'), parseNonEmptyString);
    if (!key.ok) return key;
    return parsed({ strategy: strategy.value, key: key.value });
  });
}

/** One partition-bound value; the marker kinds carry no text. */
function parseBoundValue(value: unknown, path: string): Parsed<BoundValue> {
  const kind = parseObject(value, path, BOUND_VALUE_UNION_KEYS, (object) =>
    parseEnum(
      object.kind,
      fieldPath(path, 'kind'),
      BOUND_VALUE_KINDS,
      'partition bound value kind',
    ),
  );
  if (!kind.ok) return kind;
  switch (kind.value) {
    case 'literal':
      return parseObject(value, path, BOUND_VALUE_UNION_KEYS, (object) => {
        const text = parseNonEmptyString(object.text, fieldPath(path, 'text'));
        return text.ok ? parsed<BoundValue>({ kind: 'literal', text: text.value }) : text;
      });
    case 'minvalue':
    case 'maxvalue':
    case 'null': {
      const markerKind = kind.value;
      return parseObject(value, path, BOUND_VALUE_MARKER_KEYS, () =>
        parsed<BoundValue>({ kind: markerKind }),
      );
    }
  }
}

/** A partition bound; each variant's keys are checked after its `kind` is read. */
function parsePartitionBound(value: unknown, path: string): Parsed<PartitionBound> {
  const kind = parseObject(value, path, PARTITION_BOUND_UNION_KEYS, (object) =>
    parseEnum(object.kind, fieldPath(path, 'kind'), PARTITION_BOUND_KINDS, 'partition bound kind'),
  );
  if (!kind.ok) return kind;
  switch (kind.value) {
    case 'default':
      return parseObject(value, path, PARTITION_BOUND_DEFAULT_KEYS, () =>
        parsed<PartitionBound>({ kind: 'default' }),
      );
    case 'range':
      return parseObject(value, path, PARTITION_BOUND_RANGE_KEYS, (object) => {
        const lower = parseArrayOf(object.lower, fieldPath(path, 'lower'), parseBoundValue);
        if (!lower.ok) return lower;
        const upper = parseArrayOf(object.upper, fieldPath(path, 'upper'), parseBoundValue);
        if (!upper.ok) return upper;
        return parsed<PartitionBound>({ kind: 'range', lower: lower.value, upper: upper.value });
      });
    case 'list':
      return parseObject(value, path, PARTITION_BOUND_LIST_KEYS, (object) => {
        const values = parseArrayOf(object.values, fieldPath(path, 'values'), parseBoundValue);
        return values.ok ? parsed<PartitionBound>({ kind: 'list', values: values.value }) : values;
      });
    case 'hash':
      return parseObject(value, path, PARTITION_BOUND_HASH_KEYS, (object) => {
        const modulus = parsePositiveSafeInteger(object.modulus, fieldPath(path, 'modulus'));
        if (!modulus.ok) return modulus;
        const remainder = parseNonNegativeInteger(object.remainder, fieldPath(path, 'remainder'));
        if (!remainder.ok) return remainder;
        if (remainder.value >= modulus.value) {
          return invalid(`${fieldPath(path, 'remainder')} must be less than modulus`);
        }
        return parsed<PartitionBound>({
          kind: 'hash',
          modulus: modulus.value,
          remainder: remainder.value,
        });
      });
  }
}

/** A `PARTITION OF` parent identity and bound. */
function parsePartitionOf(value: unknown, path: string): Parsed<NonNullable<Table['partitionOf']>> {
  return parseObject(value, path, PARTITION_OF_KEYS, (object) => {
    const parent = parseObject(
      object.parent,
      fieldPath(path, 'parent'),
      NAME_KEYS,
      (parentObject, at) => {
        const schema = parseNonEmptyString(parentObject.schema, fieldPath(at, 'schema'));
        if (!schema.ok) return schema;
        const name = parseNonEmptyString(parentObject.name, fieldPath(at, 'name'));
        return name.ok ? parsed<TableIdentity>({ schema: schema.value, name: name.value }) : name;
      },
    );
    if (!parent.ok) return parent;
    const bound = parsePartitionBound(object.bound, fieldPath(path, 'bound'));
    if (!bound.ok) return bound;
    return parsed({ parent: parent.value, bound: bound.value });
  });
}

/** A non-transactional detach carrier: the parent identity and the SQL mode. */
function parsePartitionDetach(value: unknown, path: string): Parsed<PartitionDetach> {
  return parseObject(value, path, PARTITION_DETACH_KEYS, (object) => {
    const parent = parseObject(
      object.parent,
      fieldPath(path, 'parent'),
      NAME_KEYS,
      (parentObject, at) => {
        const schema = parseNonEmptyString(parentObject.schema, fieldPath(at, 'schema'));
        if (!schema.ok) return schema;
        const name = parseNonEmptyString(parentObject.name, fieldPath(at, 'name'));
        return name.ok ? parsed<TableIdentity>({ schema: schema.value, name: name.value }) : name;
      },
    );
    if (!parent.ok) return parent;
    const mode = parseEnum(
      object.mode,
      fieldPath(path, 'mode'),
      PARTITION_DETACH_MODES,
      'partition detach mode',
    );
    if (!mode.ok) return mode;
    return parsed({ parent: parent.value, mode: mode.value });
  });
}

/** A source position: 0-based offset and 1-based line and column. */
function parseSourcePosition(value: unknown, path: string): Parsed<UnsupportedForm['position']> {
  return parseObject(value, path, SOURCE_POSITION_KEYS, (object) => {
    const offset = parseNonNegativeInteger(object.offset, fieldPath(path, 'offset'));
    if (!offset.ok) return offset;
    const line = parsePositiveSafeInteger(object.line, fieldPath(path, 'line'));
    if (!line.ok) return line;
    const column = parsePositiveSafeInteger(object.column, fieldPath(path, 'column'));
    if (!column.ok) return column;
    return parsed({ offset: offset.value, line: line.value, column: column.value });
  });
}

/** One named refusal: the refused form, its exact diagnostic, and its source position. */
function parseUnsupportedForm(value: unknown, path: string): Parsed<UnsupportedForm> {
  return parseObject(value, path, UNSUPPORTED_FORM_KEYS, (object) => {
    const form = parseEnum(
      object.form,
      fieldPath(path, 'form'),
      UNSUPPORTED_FORM_FORMS,
      'unsupported form',
    );
    if (!form.ok) return form;
    const detail = parseNonEmptyString(object.detail, fieldPath(path, 'detail'));
    if (!detail.ok) return detail;
    const position = parseSourcePosition(object.position, fieldPath(path, 'position'));
    if (!position.ok) return position;
    return parsed({ form: form.value, detail: detail.value, position: position.value });
  });
}

/** A column statistics target: an integer in the inclusive range 0–10000; `-1` is never stored. */
function parseStatisticsTarget(value: unknown, path: string): Parsed<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10000) {
    return invalid(`${path} is not an integer between 0 and 10000`);
  }
  return parsed(value);
}

/** A generated column: opaque expression text and the one stored/virtual bit. */
function parseGenerated(value: unknown, path: string): Parsed<GeneratedColumn> {
  return parseObject(value, path, GENERATED_KEYS, (object) => {
    const expression = parseNonEmptyString(object.expression, fieldPath(path, 'expression'));
    if (!expression.ok) return expression;
    const stored = parseBoolean(object.stored, fieldPath(path, 'stored'));
    if (!stored.ok) return stored;
    return parsed({ expression: expression.value, stored: stored.value });
  });
}

/**
 * A storage-parameter object: arbitrary non-empty keys with PostgreSQL textual string values.
 * Keys are normalized to lexicographic order so a writer's object order cannot leak into the
 * canonical bytes; an explicit empty object reads as no options.
 */
function parseStorageParameters(
  value: unknown,
  path: string,
): Parsed<Readonly<Record<string, string>>> {
  if (!isRecord(value)) return invalid(`${path} is not an object`);
  const parameters: Record<string, string> = {};
  for (const key of Object.keys(value).sort(compareStrings)) {
    if (key === '') return invalid(`${path} has an empty key`);
    const text = parseString(value[key], fieldPath(path, key));
    if (!text.ok) return text;
    parameters[key] = text.value;
  }
  return parsed(parameters);
}

function parseIdentity(value: unknown, path: string): Parsed<Identity> {
  return parseObject(value, path, IDENTITY_KEYS, (object) => {
    const generated = parseEnum(
      object.generated,
      fieldPath(path, 'generated'),
      IDENTITY_GENERATIONS,
      'identity generation',
    );
    if (!generated.ok) return generated;
    const sequenceName = parseOptional(
      object.sequenceName,
      fieldPath(path, 'sequenceName'),
      parseName,
    );
    if (!sequenceName.ok) return sequenceName;
    const increment = parseInteger(object.increment, fieldPath(path, 'increment'));
    if (!increment.ok) return increment;
    const minValue = parseInteger(object.minValue, fieldPath(path, 'minValue'));
    if (!minValue.ok) return minValue;
    const maxValue = parseInteger(object.maxValue, fieldPath(path, 'maxValue'));
    if (!maxValue.ok) return maxValue;
    const start = parseInteger(object.start, fieldPath(path, 'start'));
    if (!start.ok) return start;
    const cache = parsePositiveInteger(object.cache, fieldPath(path, 'cache'));
    if (!cache.ok) return cache;
    const cycle = parseBoolean(object.cycle, fieldPath(path, 'cycle'));
    if (!cycle.ok) return cycle;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      generated: generated.value,
      ...(sequenceName.value === undefined ? {} : { sequenceName: sequenceName.value }),
      increment: increment.value,
      minValue: minValue.value,
      maxValue: maxValue.value,
      start: start.value,
      cache: cache.value,
      cycle: cycle.value,
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

/** A primary key or unique constraint; their shapes are identical. */
function parseKey(value: unknown, path: string): Parsed<PrimaryKey> {
  return parseObject(value, path, KEY_KEYS, (object) => {
    const name = parseOptional(object.name, fieldPath(path, 'name'), parseNonEmptyString);
    if (!name.ok) return name;
    const columns = parseNonEmptyStringArray(
      object.columns,
      fieldPath(path, 'columns'),
      parseNonEmptyString,
    );
    if (!columns.ok) return columns;
    const deferrable = parseOptional(
      object.deferrable,
      fieldPath(path, 'deferrable'),
      parseBoolean,
    );
    if (!deferrable.ok) return deferrable;
    const initiallyDeferred = parseOptional(
      object.initiallyDeferred,
      fieldPath(path, 'initiallyDeferred'),
      parseBoolean,
    );
    if (!initiallyDeferred.ok) return initiallyDeferred;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      ...(name.value === undefined ? {} : { name: name.value }),
      columns: columns.value,
      ...(deferrable.value === undefined ? {} : { deferrable: deferrable.value }),
      ...(initiallyDeferred.value === undefined
        ? {}
        : { initiallyDeferred: initiallyDeferred.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

function parseCheckConstraint(value: unknown, path: string): Parsed<CheckConstraint> {
  return parseObject(value, path, CHECK_CONSTRAINT_KEYS, (object) => {
    const name = parseOptional(object.name, fieldPath(path, 'name'), parseNonEmptyString);
    if (!name.ok) return name;
    const expression = parseNonEmptyString(object.expression, fieldPath(path, 'expression'));
    if (!expression.ok) return expression;
    const enforcement = parseOptional(
      object.enforcement,
      fieldPath(path, 'enforcement'),
      parseConstraintEnforcement,
    );
    if (!enforcement.ok) return enforcement;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      ...(name.value === undefined ? {} : { name: name.value }),
      expression: expression.value,
      ...(enforcement.value === undefined ? {} : { enforcement: enforcement.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

function parseExclusionConstraint(value: unknown, path: string): Parsed<ExclusionConstraint> {
  return parseObject(value, path, EXCLUSION_CONSTRAINT_KEYS, (object) => {
    const name = parseOptional(object.name, fieldPath(path, 'name'), parseNonEmptyString);
    if (!name.ok) return name;
    const elements = parseNonEmptyString(object.elements, fieldPath(path, 'elements'));
    if (!elements.ok) return elements;
    const accessMethod = parseOptional(
      object.accessMethod,
      fieldPath(path, 'accessMethod'),
      parseNonEmptyString,
    );
    if (!accessMethod.ok) return accessMethod;
    const where = parseOptional(object.where, fieldPath(path, 'where'), parseNonEmptyString);
    if (!where.ok) return where;
    const deferrable = parseOptional(
      object.deferrable,
      fieldPath(path, 'deferrable'),
      parseBoolean,
    );
    if (!deferrable.ok) return deferrable;
    const initiallyDeferred = parseOptional(
      object.initiallyDeferred,
      fieldPath(path, 'initiallyDeferred'),
      parseBoolean,
    );
    if (!initiallyDeferred.ok) return initiallyDeferred;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      ...(name.value === undefined ? {} : { name: name.value }),
      elements: elements.value,
      ...(accessMethod.value === undefined ? {} : { accessMethod: accessMethod.value }),
      ...(where.value === undefined ? {} : { where: where.value }),
      ...(deferrable.value === undefined ? {} : { deferrable: deferrable.value }),
      ...(initiallyDeferred.value === undefined
        ? {}
        : { initiallyDeferred: initiallyDeferred.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

function parseForeignKey(value: unknown, path: string): Parsed<ForeignKey> {
  return parseObject(value, path, FOREIGN_KEY_KEYS, (object) => {
    const name = parseOptional(object.name, fieldPath(path, 'name'), parseNonEmptyString);
    if (!name.ok) return name;
    const columns = parseNonEmptyStringArray(
      object.columns,
      fieldPath(path, 'columns'),
      parseNonEmptyString,
    );
    if (!columns.ok) return columns;
    const referencedTable = parseName(object.referencedTable, fieldPath(path, 'referencedTable'));
    if (!referencedTable.ok) return referencedTable;
    const referencedColumns = parseStringArray(
      object.referencedColumns,
      fieldPath(path, 'referencedColumns'),
      parseNonEmptyString,
    );
    if (!referencedColumns.ok) return referencedColumns;
    const onUpdate = parseOptional(
      object.onUpdate,
      fieldPath(path, 'onUpdate'),
      parseReferentialAction,
    );
    if (!onUpdate.ok) return onUpdate;
    const onDelete = parseOptional(
      object.onDelete,
      fieldPath(path, 'onDelete'),
      parseReferentialAction,
    );
    if (!onDelete.ok) return onDelete;
    const enforcement = parseOptional(
      object.enforcement,
      fieldPath(path, 'enforcement'),
      parseConstraintEnforcement,
    );
    if (!enforcement.ok) return enforcement;
    const deferrable = parseOptional(
      object.deferrable,
      fieldPath(path, 'deferrable'),
      parseBoolean,
    );
    if (!deferrable.ok) return deferrable;
    const initiallyDeferred = parseOptional(
      object.initiallyDeferred,
      fieldPath(path, 'initiallyDeferred'),
      parseBoolean,
    );
    if (!initiallyDeferred.ok) return initiallyDeferred;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      ...(name.value === undefined ? {} : { name: name.value }),
      columns: columns.value,
      referencedTable: referencedTable.value,
      referencedColumns: referencedColumns.value,
      ...(onUpdate.value === undefined ? {} : { onUpdate: onUpdate.value }),
      ...(onDelete.value === undefined ? {} : { onDelete: onDelete.value }),
      ...(enforcement.value === undefined ? {} : { enforcement: enforcement.value }),
      ...(deferrable.value === undefined ? {} : { deferrable: deferrable.value }),
      ...(initiallyDeferred.value === undefined
        ? {}
        : { initiallyDeferred: initiallyDeferred.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

function parseReferentialAction(value: unknown, path: string): Parsed<ReferentialAction> {
  return parseEnum(value, path, REFERENTIAL_ACTIONS, 'referential action');
}

function parseConstraintEnforcement(value: unknown, path: string): Parsed<ConstraintEnforcement> {
  return parseEnum(value, path, CONSTRAINT_ENFORCEMENTS, 'constraint enforcement');
}

function parseIndex(value: unknown, path: string): Parsed<Index> {
  return parseObject(value, path, INDEX_KEYS, (object) => {
    const name = parseOptional(object.name, fieldPath(path, 'name'), parseNonEmptyString);
    if (!name.ok) return name;
    const unique = parseBoolean(object.unique, fieldPath(path, 'unique'));
    if (!unique.ok) return unique;
    const columnsPath = fieldPath(path, 'columns');
    const columns = parseArrayOf(object.columns, columnsPath, parseIndexElement);
    if (!columns.ok) return columns;
    if (columns.value.length === 0) return invalid(`${columnsPath} is not a non-empty list`);
    const include = parseOptional(object.include, fieldPath(path, 'include'), (value, at) =>
      parseNonEmptyStringArray(value, at, parseNonEmptyString),
    );
    if (!include.ok) return include;
    const where = parseOptional(object.where, fieldPath(path, 'where'), parseNonEmptyString);
    if (!where.ok) return where;
    const concurrently = parseOptional(
      object.concurrently,
      fieldPath(path, 'concurrently'),
      parseBoolean,
    );
    if (!concurrently.ok) return concurrently;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      ...(name.value === undefined ? {} : { name: name.value }),
      unique: unique.value,
      columns: columns.value,
      ...(include.value === undefined ? {} : { include: include.value }),
      ...(where.value === undefined ? {} : { where: where.value }),
      ...(concurrently.value === undefined ? {} : { concurrently: concurrently.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

function parseSequence(value: unknown, path: string): Parsed<Sequence> {
  return parseObject(value, path, SEQUENCE_KEYS, (object) => {
    const schema = parseNonEmptyString(object.schema, fieldPath(path, 'schema'));
    if (!schema.ok) return schema;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const dataType = parseEnum(
      object.dataType,
      fieldPath(path, 'dataType'),
      SEQUENCE_DATA_TYPES,
      'sequence data type',
    );
    if (!dataType.ok) return dataType;
    const increment = parseInteger(object.increment, fieldPath(path, 'increment'));
    if (!increment.ok) return increment;
    const minValue = parseInteger(object.minValue, fieldPath(path, 'minValue'));
    if (!minValue.ok) return minValue;
    const maxValue = parseInteger(object.maxValue, fieldPath(path, 'maxValue'));
    if (!maxValue.ok) return maxValue;
    const start = parseInteger(object.start, fieldPath(path, 'start'));
    if (!start.ok) return start;
    const cache = parsePositiveInteger(object.cache, fieldPath(path, 'cache'));
    if (!cache.ok) return cache;
    const cycle = parseBoolean(object.cycle, fieldPath(path, 'cycle'));
    if (!cycle.ok) return cycle;
    const ownedBy = parseOptional(object.ownedBy, fieldPath(path, 'ownedBy'), parseOwner);
    if (!ownedBy.ok) return ownedBy;
    const owner = parseOptional(object.owner, fieldPath(path, 'owner'), parseNonEmptyString);
    if (!owner.ok) return owner;
    const privileges = parseOptional(
      object.privileges,
      fieldPath(path, 'privileges'),
      (value, at) => parseArrayOf(value, at, parseGrant),
    );
    if (!privileges.ok) return privileges;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      schema: schema.value,
      name: name.value,
      dataType: dataType.value,
      increment: increment.value,
      minValue: minValue.value,
      maxValue: maxValue.value,
      start: start.value,
      cache: cache.value,
      cycle: cycle.value,
      ...(ownedBy.value === undefined ? {} : { ownedBy: ownedBy.value }),
      ...(owner.value === undefined ? {} : { owner: owner.value }),
      ...(privileges.value === undefined ? {} : { privileges: canonicalGrants(privileges.value) }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

function parseOwner(value: unknown, path: string): Parsed<SequenceOwner> {
  return parseObject(value, path, OWNER_KEYS, (object) => {
    const table = parseName(object.table, fieldPath(path, 'table'));
    if (!table.ok) return table;
    const column = parseNonEmptyString(object.column, fieldPath(path, 'column'));
    if (!column.ok) return column;
    return parsed({ table: table.value, column: column.value });
  });
}

/**
 * A view or materialized view: the identity, the `materialized` discriminator, the opaque
 * definition, the matview-only `indexes`, and the optional check option. A materialized view
 * cannot carry a check option and a plain view cannot carry a non-empty `indexes`, so both pairs
 * fail closed rather than reaching a plan that would drop a real object silently.
 */
function parseView(value: unknown, path: string): Parsed<View> {
  return parseObject(value, path, VIEW_KEYS, (object) => {
    const schema = parseNonEmptyString(object.schema, fieldPath(path, 'schema'));
    if (!schema.ok) return schema;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const materialized = parseBoolean(object.materialized, fieldPath(path, 'materialized'));
    if (!materialized.ok) return materialized;
    const definition = parseNonEmptyString(object.definition, fieldPath(path, 'definition'));
    if (!definition.ok) return definition;
    const columns = parseOptional(object.columns, fieldPath(path, 'columns'), (value, at) =>
      parseArrayOf(value, at, parseViewOutputColumn),
    );
    if (!columns.ok) return columns;
    const dependsOn = parseOptional(object.dependsOn, fieldPath(path, 'dependsOn'), (value, at) =>
      parseArrayOf(value, at, parseViewDependency),
    );
    if (!dependsOn.ok) return dependsOn;
    const indexes = parseOptional(object.indexes, fieldPath(path, 'indexes'), (value, at) =>
      parseArrayOf(value, at, parseIndex),
    );
    if (!indexes.ok) return indexes;
    if (indexes.value !== undefined && indexes.value.length > 0 && !materialized.value) {
      return invalid(`${fieldPath(path, 'indexes')} is not valid on a plain view`);
    }
    const checkOption = parseOptional(
      object.checkOption,
      fieldPath(path, 'checkOption'),
      parseViewCheckOption,
    );
    if (!checkOption.ok) return checkOption;
    if (checkOption.value !== undefined && materialized.value) {
      return invalid(`${fieldPath(path, 'checkOption')} is not valid on a materialized view`);
    }
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      schema: schema.value,
      name: name.value,
      materialized: materialized.value,
      definition: definition.value,
      ...(columns.value === undefined || columns.value.length === 0
        ? {}
        : { columns: columns.value }),
      ...(dependsOn.value === undefined || dependsOn.value.length === 0
        ? {}
        : { dependsOn: dependsOn.value }),
      ...(indexes.value === undefined || indexes.value.length === 0
        ? {}
        : { indexes: indexes.value }),
      ...(checkOption.value === undefined ? {} : { checkOption: checkOption.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

/**
 * One output column: a non-empty name and a type string. An empty type is valid — importers
 * write it when a dump carries no type — and only a verifiable list can drive the preflight.
 */
function parseViewOutputColumn(value: unknown, path: string): Parsed<ViewOutputColumn> {
  return parseObject(value, path, VIEW_COLUMN_KEYS, (object) => {
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const type = parseString(object.type, fieldPath(path, 'type'));
    if (!type.ok) return type;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      name: name.value,
      type: type.value,
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

/**
 * One dependency fact: a required discriminator, then a schema-qualified identity. The
 * discriminator fails closed so a table dependency can never be read as an unmodeled view.
 */
function parseViewDependency(value: unknown, path: string): Parsed<ViewDependency> {
  return parseObject(value, path, VIEW_DEPENDENCY_KEYS, (object) => {
    const kind = parseEnum(
      object.kind,
      fieldPath(path, 'kind'),
      VIEW_DEPENDENCY_KINDS,
      'view dependency kind',
    );
    if (!kind.ok) return kind;
    const schema = parseNonEmptyString(object.schema, fieldPath(path, 'schema'));
    if (!schema.ok) return schema;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    return parsed({ kind: kind.value, schema: schema.value, name: name.value });
  });
}

function parseViewCheckOption(value: unknown, path: string): Parsed<ViewCheckOption> {
  return parseEnum(value, path, VIEW_CHECK_OPTIONS, 'view check option');
}

/**
 * An extension: a database-unique name, the schema it is installed in, and an optional comment.
 * The name stands alone — it is never schema-qualified — while the schema is a required
 * attribute, so both are non-empty and the comment follows the entity-comment contract.
 */
function parseExtension(value: unknown, path: string): Parsed<Extension> {
  return parseObject(value, path, EXTENSION_KEYS, (object) => {
    const schema = parseNonEmptyString(object.schema, fieldPath(path, 'schema'));
    if (!schema.ok) return schema;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    return parsed({
      schema: schema.value,
      name: name.value,
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    });
  });
}

/** One routine privilege: the grant fields plus the required grant/revoke action. */
function parseRoutinePrivilege(value: unknown, path: string): Parsed<RoutinePrivilege> {
  return parseObject(value, path, ROUTINE_PRIVILEGE_KEYS, (object) => {
    const grantee = parseNonEmptyString(object.grantee, fieldPath(path, 'grantee'));
    if (!grantee.ok) return grantee;
    const privileges =
      object.privileges === 'ALL'
        ? parsed<RoutinePrivilege['privileges']>('ALL')
        : parseNonEmptyStringArray(object.privileges, fieldPath(path, 'privileges'));
    if (!privileges.ok) return privileges;
    const columns = parseOptional(object.columns, fieldPath(path, 'columns'), (value, at) =>
      parseNonEmptyStringArray(value, at),
    );
    if (!columns.ok) return columns;
    const grantOption = parseOptional(
      object.grantOption,
      fieldPath(path, 'grantOption'),
      parseBoolean,
    );
    if (!grantOption.ok) return grantOption;
    const action = parseEnum(
      object.action,
      fieldPath(path, 'action'),
      ROUTINE_PRIVILEGE_ACTIONS,
      'routine privilege action',
    );
    if (!action.ok) return action;
    return parsed({
      grantee: grantee.value,
      privileges: privileges.value,
      ...(columns.value === undefined ? {} : { columns: columns.value }),
      ...(grantOption.value === undefined ? {} : { grantOption: grantOption.value }),
      action: action.value,
    });
  });
}

/** One parameter descriptor: a required mode and type, with optional name and default. */
function parseRoutineArgument(value: unknown, path: string): Parsed<RoutineArgument> {
  return parseObject(value, path, ROUTINE_ARGUMENT_KEYS, (object) => {
    const mode = parseEnum(
      object.mode,
      fieldPath(path, 'mode'),
      ROUTINE_ARGUMENT_MODES,
      'routine argument mode',
    );
    if (!mode.ok) return mode;
    const name = parseOptional(object.name, fieldPath(path, 'name'), parseNonEmptyString);
    if (!name.ok) return name;
    const type = parseNonEmptyString(object.type, fieldPath(path, 'type'));
    if (!type.ok) return type;
    const fallback = parseOptional(object.default, fieldPath(path, 'default'), parseNonEmptyString);
    if (!fallback.ok) return fallback;
    return parsed({
      mode: mode.value,
      ...(name.value === undefined ? {} : { name: name.value }),
      type: type.value,
      ...(fallback.value === undefined ? {} : { default: fallback.value }),
    });
  });
}

/** A `SET` option map: opaque key → textual value pairs, each value a non-empty string. */
function parseSetOptions(value: unknown, path: string): Parsed<Record<string, string>> {
  if (!isRecord(value)) return invalid(`${path} is not an object`);
  const result: Record<string, string> = {};
  for (const key of Object.keys(value)) {
    const parsedValue = parseNonEmptyString(value[key], fieldPath(path, key));
    if (!parsedValue.ok) return parsedValue;
    result[key] = parsedValue.value;
  }
  return parsed(result);
}

/** A source position and diagnostic for a named form the importer refused. */
function parseProgrammableUnsupportedForm(
  value: unknown,
  path: string,
): Parsed<ProgrammableUnsupportedForm> {
  return parseObject(value, path, UNSUPPORTED_FORM_KEYS, (object) => {
    const form = parseNonEmptyString(object.form, fieldPath(path, 'form'));
    if (!form.ok) return form;
    const detail = parseNonEmptyString(object.detail, fieldPath(path, 'detail'));
    if (!detail.ok) return detail;
    const position = parseSourcePosition(object.position, fieldPath(path, 'position'));
    if (!position.ok) return position;
    return parsed({ form: form.value, detail: detail.value, position: position.value });
  });
}

function parseProgrammableUnsupportedForms(
  value: unknown,
  path: string,
): Parsed<ProgrammableUnsupportedForm[]> {
  return parseArrayOf(value, path, parseProgrammableUnsupportedForm);
}

/** A numeric option (`cost`/`rows`): a non-negative safe integer. */
function parseCostOrRows(value: unknown, path: string): Parsed<number> {
  return parseNonNegativeInteger(value, path);
}

function parseRoutine(value: unknown, path: string): Parsed<Routine> {
  return parseObject(value, path, ROUTINE_KEYS, (object) => {
    const schema = parseNonEmptyString(object.schema, fieldPath(path, 'schema'));
    if (!schema.ok) return schema;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    // `args` may be empty for a zero-argument routine, so allow an empty list.
    const argsList = parseStringArray(object.args, fieldPath(path, 'args'), parseNonEmptyString);
    if (!argsList.ok) return argsList;
    const kind = parseEnum(object.kind, fieldPath(path, 'kind'), ROUTINE_KINDS, 'routine kind');
    if (!kind.ok) return kind;
    const parameters = parseOptional(
      object.parameters,
      fieldPath(path, 'parameters'),
      (value, at) => parseArrayOf(value, at, parseRoutineArgument),
    );
    if (!parameters.ok) return parameters;
    if (parameters.value !== undefined) {
      // `args` is the identity the DROP/COMMENT/GRANT statements spell, while `parameters`
      // is what CREATE renders: one routine cannot have a different number of input
      // parameters on each side, or a drop would address another overload (or none).
      const inputCount = parameters.value.filter(
        (parameter) => parameter.mode !== 'out' && parameter.mode !== 'table',
      ).length;
      if (argsList.value.length !== inputCount) {
        return invalid(
          `${fieldPath(path, 'args')} names ${argsList.value.length} input types but its parameters have ${inputCount}`,
        );
      }
    } else if (argsList.value.length > 0) {
      // Without `parameters`, CREATE would render no arguments at all while the identity
      // names some: the same drop-addresses-nothing mismatch the count check guards.
      return invalid(
        `${fieldPath(path, 'args')} names ${argsList.value.length} input types but its parameters are absent`,
      );
    }
    const body = parseString(object.body, fieldPath(path, 'body'));
    if (!body.ok) return body;
    const bodyKind = parseEnum(
      object.bodyKind,
      fieldPath(path, 'bodyKind'),
      ROUTINE_BODY_KINDS,
      'routine body kind',
    );
    if (!bodyKind.ok) return bodyKind;
    const language = parseOptional(
      object.language,
      fieldPath(path, 'language'),
      parseNonEmptyString,
    );
    if (!language.ok) return language;
    const volatility = parseEnum(
      object.volatility,
      fieldPath(path, 'volatility'),
      ROUTINE_VOLATILITIES,
      'routine volatility',
    );
    if (!volatility.ok) return volatility;
    const strict = parseBoolean(object.strict, fieldPath(path, 'strict'));
    if (!strict.ok) return strict;
    const security = parseEnum(
      object.security,
      fieldPath(path, 'security'),
      ROUTINE_SECURITIES,
      'routine security',
    );
    if (!security.ok) return security;
    const parallel = parseEnum(
      object.parallel,
      fieldPath(path, 'parallel'),
      ROUTINE_PARALLELS,
      'routine parallel',
    );
    if (!parallel.ok) return parallel;
    const cost = parseOptional(object.cost, fieldPath(path, 'cost'), parseCostOrRows);
    if (!cost.ok) return cost;
    const rows = parseOptional(object.rows, fieldPath(path, 'rows'), parseCostOrRows);
    if (!rows.ok) return rows;
    const support = parseOptional(object.support, fieldPath(path, 'support'), parseNonEmptyString);
    if (!support.ok) return support;
    const set = parseOptional(object.set, fieldPath(path, 'set'), parseSetOptions);
    if (!set.ok) return set;
    const window = parseOptional(object.window, fieldPath(path, 'window'), parseBoolean);
    if (!window.ok) return window;
    const leakproof = parseOptional(object.leakproof, fieldPath(path, 'leakproof'), parseBoolean);
    if (!leakproof.ok) return leakproof;
    const returnType = parseOptional(
      object.returnType,
      fieldPath(path, 'returnType'),
      parseNonEmptyString,
    );
    if (!returnType.ok) return returnType;
    const owner = parseOptional(object.owner, fieldPath(path, 'owner'), parseNonEmptyString);
    if (!owner.ok) return owner;
    const privileges = parseOptional(
      object.privileges,
      fieldPath(path, 'privileges'),
      (value, at) => parseArrayOf(value, at, parseRoutinePrivilege),
    );
    if (!privileges.ok) return privileges;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    const replace = parseOptional(object.replace, fieldPath(path, 'replace'), parseBoolean);
    if (!replace.ok) return replace;
    const unsupportedForms = parseOptional(
      object.unsupportedForms,
      fieldPath(path, 'unsupportedForms'),
      parseProgrammableUnsupportedForms,
    );
    if (!unsupportedForms.ok) return unsupportedForms;
    return parsed({
      schema: schema.value,
      name: name.value,
      args: argsList.value,
      kind: kind.value,
      ...(parameters.value === undefined ? {} : { parameters: parameters.value }),
      body: body.value,
      bodyKind: bodyKind.value,
      ...(language.value === undefined ? {} : { language: language.value }),
      volatility: volatility.value,
      strict: strict.value,
      security: security.value,
      parallel: parallel.value,
      ...(cost.value === undefined ? {} : { cost: cost.value }),
      ...(rows.value === undefined ? {} : { rows: rows.value }),
      ...(support.value === undefined ? {} : { support: support.value }),
      ...(set.value === undefined ? {} : { set: set.value }),
      ...(window.value === undefined ? {} : { window: window.value }),
      ...(leakproof.value === undefined ? {} : { leakproof: leakproof.value }),
      ...(returnType.value === undefined ? {} : { returnType: returnType.value }),
      ...(owner.value === undefined ? {} : { owner: owner.value }),
      ...(privileges.value === undefined
        ? {}
        : { privileges: canonicalRoutinePrivileges(privileges.value) }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
      ...(replace.value === true ? { replace: true } : {}),
      ...(unsupportedForms.value === undefined ? {} : { unsupportedForms: unsupportedForms.value }),
    });
  });
}

function parseTrigger(value: unknown, path: string): Parsed<Trigger> {
  return parseObject(value, path, TRIGGER_KEYS, (object) => {
    const table = parseName(object.table, fieldPath(path, 'table'));
    if (!table.ok) return table;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const timing = parseEnum(
      object.timing,
      fieldPath(path, 'timing'),
      TRIGGER_TIMINGS,
      'trigger timing',
    );
    if (!timing.ok) return timing;
    const events = parseArrayOf(object.events, fieldPath(path, 'events'), (value, at) =>
      parseEnum(value, at, TRIGGER_EVENTS, 'trigger event'),
    );
    if (!events.ok) return events;
    // Stored in pg_get_triggerdef's order whatever the author wrote, so a hand-authored
    // workspace in declaration order diffs equal to an import.
    const canonicalEvents = TRIGGER_EVENTS.filter((event) => events.value.includes(event));
    const level = parseOptional(object.level, fieldPath(path, 'level'), (value, at) =>
      parseEnum(value, at, TRIGGER_LEVELS, 'trigger level'),
    );
    if (!level.ok) return level;
    const routine = parseName(object.function, fieldPath(path, 'function'));
    if (!routine.ok) return routine;
    const columns = parseOptional(object.columns, fieldPath(path, 'columns'), (value, at) =>
      parseNonEmptyStringArray(value, at),
    );
    if (!columns.ok) return columns;
    const when = parseOptional(object.when, fieldPath(path, 'when'), parseNonEmptyString);
    if (!when.ok) return when;
    const constraint = parseOptional(
      object.constraint,
      fieldPath(path, 'constraint'),
      parseBoolean,
    );
    if (!constraint.ok) return constraint;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    const unsupportedForms = parseOptional(
      object.unsupportedForms,
      fieldPath(path, 'unsupportedForms'),
      parseProgrammableUnsupportedForms,
    );
    if (!unsupportedForms.ok) return unsupportedForms;
    return parsed({
      table: table.value,
      name: name.value,
      timing: timing.value,
      events: canonicalEvents,
      ...(level.value === undefined ? {} : { level: level.value }),
      function: routine.value,
      ...(columns.value === undefined ? {} : { columns: columns.value }),
      ...(when.value === undefined ? {} : { when: when.value }),
      ...(constraint.value === undefined ? {} : { constraint: constraint.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
      ...(unsupportedForms.value === undefined ? {} : { unsupportedForms: unsupportedForms.value }),
    });
  });
}

function parseRule(value: unknown, path: string): Parsed<Rule> {
  return parseObject(value, path, RULE_KEYS, (object) => {
    const table = parseName(object.table, fieldPath(path, 'table'));
    if (!table.ok) return table;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    const event = parseEnum(object.event, fieldPath(path, 'event'), RULE_EVENTS, 'rule event');
    if (!event.ok) return event;
    const also = parseOptional(object.also, fieldPath(path, 'also'), parseBoolean);
    if (!also.ok) return also;
    const where = parseOptional(object.where, fieldPath(path, 'where'), parseNonEmptyString);
    if (!where.ok) return where;
    const comment = parseOptional(object.comment, fieldPath(path, 'comment'), parseComment);
    if (!comment.ok) return comment;
    const unsupportedForms = parseOptional(
      object.unsupportedForms,
      fieldPath(path, 'unsupportedForms'),
      parseProgrammableUnsupportedForms,
    );
    if (!unsupportedForms.ok) return unsupportedForms;
    return parsed({
      table: table.value,
      name: name.value,
      event: event.value,
      ...(also.value === true ? { also: true } : {}),
      ...(where.value === undefined ? {} : { where: where.value }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
      ...(unsupportedForms.value === undefined ? {} : { unsupportedForms: unsupportedForms.value }),
    });
  });
}

/**
 * A schema-qualified name. Table identities, sequence identities, and identity sequence
 * names are structurally identical, so one parser serves all three.
 */
function parseName(value: unknown, path: string): Parsed<TableIdentity> {
  return parseObject(value, path, NAME_KEYS, (object) => {
    const schema = parseNonEmptyString(object.schema, fieldPath(path, 'schema'));
    if (!schema.ok) return schema;
    const name = parseNonEmptyString(object.name, fieldPath(path, 'name'));
    if (!name.ok) return name;
    return parsed({ schema: schema.value, name: name.value });
  });
}

/** The JSON path of `key` under `path`; at the root, just `key`. */
function fieldPath(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

/** How to name `path` in a message; the root path stands for the model itself. */
function subject(path: string): string {
  return path === '' ? 'the model' : path;
}

/** Whether `value` is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
