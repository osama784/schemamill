import { randomUUID } from 'node:crypto';
import { lstat, link, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * The one exclusive-create publisher shared by `export`, `compare`, `plan`, and `introspect`: `lstat` the
 * target, write a uniquely named sibling temp, `link` temp to target, then `unlink` temp.
 * `rename` never appears: on POSIX it overwrites and would resurrect a silent-overwrite race.
 * `lstat` never follows a symlink, so a dangling symlink still refuses as an existing target.
 * `EEXIST` from the link maps to already-exists, and `ENOENT`/`ENOTDIR` to a missing parent
 * directory; every other failure is the stable Node `error.code`, never a locale-dependent OS
 * message. On any failure the temp is removed and no artifact is published; a post-link `unlink`
 * failure is a success with a named residual temp file.
 *
 * `targetNoun` parameterizes the one diagnostic template: `export` passes `export target` and
 * `compare`/`plan`/`introspect` pass `output target`, the filesystem destination distinct from
 * the diff's Target side. Returns `undefined` on success, or the single diagnostic line to print
 * on stderr.
 */
export async function publishArtifact(
  out: string,
  artifact: string,
  targetNoun: string,
): Promise<string | undefined> {
  const target = resolve(process.cwd(), out);
  const parent = dirname(target);
  try {
    const existing = await lstat(target);
    if (existing.isDirectory()) return `schemamill: ${targetNoun} is a directory: ${target}`;
    return `schemamill: ${targetNoun} already exists: ${target}`;
  } catch (error) {
    const code = failureCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return `schemamill: cannot write ${targetNoun} ${target}: ${code}`;
    }
  }

  const temp = join(parent, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, artifact, { flag: 'wx' });
  } catch (error) {
    await removeTemp(temp);
    return writeFailure(target, parent, error, targetNoun);
  }
  try {
    await link(temp, target);
  } catch (error) {
    await removeTemp(temp);
    return writeFailure(target, parent, error, targetNoun);
  }
  await removeTemp(temp);
  return undefined;
}

/**
 * Routes one artifact to stdout when `out` is absent, or publishes it at `out` when present.
 * A publish failure writes its one diagnostic line to stderr and returns `false`; the caller
 * sets the exit code to 1. Returns `true` when the artifact was written or published.
 */
export async function emitOut(
  out: string | undefined,
  artifact: string,
  targetNoun: string,
): Promise<boolean> {
  if (out === undefined) {
    process.stdout.write(artifact);
    return true;
  }
  const diagnostic = await publishArtifact(out, artifact, targetNoun);
  if (diagnostic === undefined) return true;
  process.stderr.write(`${diagnostic}\n`);
  return false;
}

/** Maps one write/link failure to its single diagnostic line, using only stable error codes. */
function writeFailure(target: string, parent: string, error: unknown, targetNoun: string): string {
  const code = failureCode(error);
  if (code === 'EEXIST') return `schemamill: ${targetNoun} already exists: ${target}`;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return `schemamill: ${targetNoun} directory does not exist: ${parent}`;
  }
  return `schemamill: cannot write ${targetNoun} ${target}: ${code}`;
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
