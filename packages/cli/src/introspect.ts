import { serializeModel } from '@schemamill/core';
import type { CatalogReader, Diagnostic, Model, ReadResult } from '@schemamill/core';
import { catalogReader } from '@schemamill/postgres';
import type { Command } from 'commander';

import { formatDiagnostics, hasErrors } from './diagnostics.ts';
import { emitOut } from './publish.ts';

/**
 * The `introspect` command: one live PostgreSQL catalog read in, one canonical model on stdout.
 *
 * The read goes through the one connection path `@schemamill/postgres` already exposes —
 * `catalogReader.introspect` — taking the optional `url` positional when given and otherwise
 * the `SCHEMAMILL_TEST_PG_URL` environment variable; an empty value in either position counts as
 * unset. An unset URL is not a no-op: it prints one `schemamill:` reason line and exits 1, the
 * same discipline `report` uses for a missing dump. A thrown read (transport, unparseable payload,
 * or payload-contract violation) emits a single `schemamill:`-prefixed stderr report,
 * `schemamill: catalog read failed: <message>`; the thrown error's own wording is carried verbatim
 * and may itself span lines, so the CLI never claims a provenance or a failure class it did not
 * establish.
 *
 * stdout carries only the bare `serializeModel` bytes — the canonical model JSON, byte-identical
 * to `export --format json`, with no envelope. Catalog findings go to stderr through
 * `formatDiagnostics('database', …)`: one counts line, plus one line per skip and flag under
 * `--verbose`. Findings carry no source position, so no `line:column` suffix is printed. Exit
 * is 0 unless a read returned an `error` diagnostic.
 *
 * `--out <path>` routes those same `serializeModel` bytes to a file destination through the shared
 * exclusive-create publisher (`emitOut` in `publish.ts`), with the `output target` noun; stdout is
 * empty and stderr diagnostics and exit codes are unchanged from the same invocation without
 * `--out`. A read with an `error` diagnostic publishes no artifact and leaves any target untouched
 * (a model carrying errors must not be persisted); that branch and all read/usage failures happen
 * before any path check or filesystem access.
 *
 * The optional `reader` parameter is the seam unit tests use to inject a fake read; the command
 * registered on the real program always uses `catalogReader`.
 */
export function registerIntrospect(
  program: Command,
  reader: CatalogReader<string, Model, Diagnostic> = catalogReader,
): void {
  program
    .command('introspect')
    .description('Print the canonical model of one live PostgreSQL database.')
    .argument(
      '[url]',
      'libpq connection string (URI or keyword/value) (default: SCHEMAMILL_TEST_PG_URL)',
    )
    .option('--verbose', 'list every catalog diagnostic')
    .option('--out <path>', 'write the artifact to a file instead of stdout')
    .action(async (url: string | undefined, options: { verbose?: boolean; out?: string }) => {
      const connection = url || process.env.SCHEMAMILL_TEST_PG_URL || undefined;
      if (connection === undefined) {
        process.stderr.write('schemamill: SCHEMAMILL_TEST_PG_URL is not set\n');
        process.exitCode = 1;
        return;
      }

      let result: ReadResult<Model, Diagnostic>;
      try {
        result = await reader.introspect(connection);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`schemamill: catalog read failed: ${message}\n`);
        process.exitCode = 1;
        return;
      }

      const artifact = serializeModel(result.model);
      const diagnosticsText = formatDiagnostics(
        'database',
        result.diagnostics,
        options.verbose === true,
      );

      if (options.out === undefined) {
        process.stdout.write(artifact);
        process.stderr.write(diagnosticsText);
        process.exitCode = hasErrors(result.diagnostics) ? 1 : 0;
        return;
      }

      process.stderr.write(diagnosticsText);
      if (hasErrors(result.diagnostics)) {
        process.exitCode = 1;
        return;
      }
      const published = await emitOut(options.out, artifact, 'output target');
      if (!published) {
        process.exitCode = 1;
        return;
      }
      process.exitCode = 0;
    });
}
