import { randomUUID } from 'node:crypto';
import { lstat, link, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { plan, resolveWorkspace, serializeModel } from '@schemamill/core';
import type { Model } from '@schemamill/core';
import { RenderRefusalError, renderSql } from '@schemamill/postgres';
import type { Command } from 'commander';

import { renderMarkdown } from './markdown.ts';
import { planOrReport } from './run.ts';
import { validateTargetVersion } from './target-version.ts';

/**
 * The `export` command: project the workspace's canonical model into one reviewable artifact,
 * migration-style DDL, a readable Markdown projection, or canonical JSON, on stdout or at a
 * caller-chosen `--out <path>` file.
 *
 * The input is the workspace resolved from `process.cwd()` — no positional path, no dump
 * import, no database — so export is the read-only projection out of the workspace, never a
 * migration. `--format ddl` (the default) renders
 * `renderSql(plan(EMPTY_MODEL, model), { targetVersion })` against a typed local empty
 * baseline: the script builds the whole model on an empty database, and its ordering is the
 * plan's contract — schemas by name, then extensions, then the existing plan order (see
 * `docs/plans/export.md`, D7). `--target-version <major>` (default 13) declares the PostgreSQL
 * major the DDL is generated for and is validated against the same 13–18 span as `plan` before
 * any filesystem access. Every export step is a create, and create paths never consult the
 * target, so the projection is byte-invariant across the accepted majors today; the flag is
 * parity plumbing until a version-sensitive create form exists. The workspace model is also
 * passed to the render gate, so a declaration it carries below the declared major's floor refuses
 * the DDL artifact. `--format json` prints `serializeModel(model)` byte for byte: the canonical
 * model, bare, with no wrapper and no version; it returns before rendering and cannot refuse.
 * `--format markdown` prints `renderMarkdown(model)`: a deterministic, readable projection that
 * sorts every collection and keeps each value on one line, with no wrapper, and likewise returns
 * before rendering. All three projections can go to a file: `--out` resolves relative paths
 * against `process.cwd()`, creates no parent directory and no overwrite, and emits nothing to
 * either stream on success; `-` is a literal filename, never stdout magic.
 *
 * Failures never leave partial output. An invalid `--format` or `--target-version` is a usage
 * error before any filesystem access; a workspace failure, a plan-time contract error (a target
 * sequence whose `ownedBy` does not resolve), or a render refusal writes one `schemamill: …`
 * line to stderr, sets the exit code to 1, and leaves stdout empty — none can reach the publish
 * seam. The plan is built before the `--format` branch, so canonical JSON and Markdown are
 * projections of a model that already passed the contract. The artifact bytes are computed in
 * full before the `--out` path check, so a refusal can never leave a temp file. Any other render
 * failure is a bug and crashes. An empty model exports `''` as DDL, the empty-model bytes as JSON,
 * and `# Schema\n` as Markdown.
 */

/** The empty baseline the DDL projection renders the workspace model against. */
const EMPTY_MODEL: Model = { tables: [], sequences: [], views: [], extensions: [] };

interface ExportOptions {
  readonly format: string;
  readonly targetVersion: string;
  readonly out?: string;
}

/**
 * Publishes `artifact` at `out` with exactly one exclusive-create algorithm: `lstat` the target,
 * write a uniquely named sibling temp, `link` temp to target, then `unlink` temp. `rename` never
 * appears: on POSIX it overwrites and would resurrect a silent-overwrite race. `lstat` never
 * follows a symlink, so a dangling symlink still refuses as an existing target. `EEXIST` from
 * the link maps to already-exists, and `ENOENT`/`ENOTDIR` to a missing parent directory; every
 * other failure is the stable Node `error.code`, never a locale-dependent OS message. On any
 * failure the temp is removed and no artifact is published; a post-link `unlink` failure is a
 * success with a named residual temp file.
 */
async function publishArtifact(out: string, artifact: string): Promise<string | undefined> {
  const target = resolve(process.cwd(), out);
  const parent = dirname(target);
  try {
    const existing = await lstat(target);
    if (existing.isDirectory()) return `schemamill: export target is a directory: ${target}`;
    return `schemamill: export target already exists: ${target}`;
  } catch (error) {
    const code = failureCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return `schemamill: cannot write export target ${target}: ${code}`;
    }
  }

  const temp = join(parent, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, artifact, { flag: 'wx' });
  } catch (error) {
    await removeTemp(temp);
    return writeFailure(target, parent, error);
  }
  try {
    await link(temp, target);
  } catch (error) {
    await removeTemp(temp);
    return writeFailure(target, parent, error);
  }
  await removeTemp(temp);
  return undefined;
}

/** Maps one write/link failure to its single diagnostic line, using only stable error codes. */
function writeFailure(target: string, parent: string, error: unknown): string {
  const code = failureCode(error);
  if (code === 'EEXIST') return `schemamill: export target already exists: ${target}`;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return `schemamill: export target directory does not exist: ${parent}`;
  }
  return `schemamill: cannot write export target ${target}: ${code}`;
}

/** The stable Node code, or `UNKNOWN` for a non-system error — never an OS reason string. */
function failureCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

/** Best-effort temp cleanup; the temp may never have been created. */
async function removeTemp(temp: string): Promise<void> {
  try {
    await unlink(temp);
  } catch {
    // A post-link unlink failure leaves a named residual and still counts as a published target.
  }
}

/** Registers `schemamill export` on `program`. */
export function registerExport(program: Command): void {
  program
    .command('export')
    .description('Print the workspace model as DDL, Markdown, or canonical JSON.')
    .option('--format <format>', 'output format: ddl, json, markdown', 'ddl')
    .option('--target-version <major>', 'PostgreSQL major (13-18)', '13')
    .option('--out <path>', 'write the artifact to a file instead of stdout')
    .action(async (options: ExportOptions, command: Command) => {
      const format = options.format;
      if (format !== 'ddl' && format !== 'json' && format !== 'markdown') {
        command.error('error: --format must be "ddl", "json", or "markdown"');
      }
      validateTargetVersion(command, options.targetVersion);
      const resolution = await resolveWorkspace(process.cwd());
      if (!resolution.ok) {
        process.stderr.write(`schemamill: ${resolution.diagnostic.message}\n`);
        process.exitCode = 1;
        return;
      }
      const projectable = planOrReport(() => plan(EMPTY_MODEL, resolution.model));
      if (projectable === undefined) return;

      // The single artifact seam: WS3 prefixes the DDL banner here, before any filesystem access.
      let artifact: string;
      if (format === 'markdown') {
        artifact = renderMarkdown(resolution.model);
      } else if (format === 'json') {
        artifact = serializeModel(resolution.model);
      } else {
        try {
          artifact = renderSql(projectable, {
            targetVersion: Number(options.targetVersion),
            baseline: EMPTY_MODEL,
            targetModel: resolution.model,
          });
        } catch (error) {
          if (!(error instanceof RenderRefusalError)) throw error;
          process.stderr.write(`schemamill: ${error.message}\n`);
          process.exitCode = 1;
          return;
        }
      }

      if (options.out === undefined) {
        process.stdout.write(artifact);
        return;
      }
      const diagnostic = await publishArtifact(options.out, artifact);
      if (diagnostic !== undefined) {
        process.stderr.write(`${diagnostic}\n`);
        process.exitCode = 1;
      }
    });
}
