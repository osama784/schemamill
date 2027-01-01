import { resolve } from 'node:path';

import { initWorkspace } from '@schemamill/core';
import type { CatalogReader, Diagnostic, Model, ReadResult } from '@schemamill/core';
import { catalogReader } from '@schemamill/postgres';
import { Option } from 'commander';
import type { Command } from 'commander';

import { formatDiagnostics, hasErrors } from './diagnostics.ts';
import { importSide, readDump, readStdin } from './run.ts';

/**
 * The `init` command: create a workspace in a directory, optionally populated from a DDL dump
 * or a live PostgreSQL database.
 *
 * The two population options are mutually exclusive. `--from <dump>` populates the workspace
 * with the dump's imported model (`-` reads the dump from stdin); `--from-url <uri>` reads one
 * live catalog through `@schemamill/postgres`'s `catalogReader` and uses its model. Without
 * either, the workspace holds the empty model. Both paths follow read → diagnose → refuse →
 * create: a read/import/transport failure prints one `schemamill: …` line and exits 1 before
 * the target is touched; findings print on stderr under `source` for a dump and `database`
 * for a catalog read (errors always, skips and flags under `--verbose`); any `error`
 * diagnostic exits 1 without creating a workspace. A present-but-empty `--from-url` is
 * rejected before any read. Only a clean or skip/flag-only population reaches `initWorkspace`,
 * whose refusals keep their `schemamill: <message>` line.
 *
 * Wiring only — the layout, refusals, and empty model come from `@schemamill/core`'s
 * `initWorkspace`; the dump plumbing, catalog seam, and diagnostics come from `run.ts`,
 * `@schemamill/postgres`, and `diagnostics.ts`. The optional `reader` parameter is the seam
 * unit tests use to inject a fake read; the command on the real program always uses
 * `catalogReader`. Success prints one `Initialized workspace at <absolute path>` line on
 * stdout and exits 0, matching the other commands' stream and exit conventions.
 */

interface InitOptions {
  readonly from?: string;
  readonly fromUrl?: string;
  readonly verbose?: boolean;
}

/** Registers `schemamill init` on `program`. */
export function registerInit(
  program: Command,
  reader: CatalogReader<string, Model, Diagnostic> = catalogReader,
): void {
  program
    .command('init')
    .description('Create a workspace in a directory.')
    .argument('[path]', 'directory for the workspace (default: the current directory)', '.')
    .option('--from <dump>', 'import a DDL dump into the new workspace (- for stdin)')
    .addOption(
      new Option(
        '--from-url <uri>',
        'populate the new workspace from a live PostgreSQL database',
      ).conflicts('from'),
    )
    .option('--verbose', 'list every import diagnostic')
    .action(async (path: string, options: InitOptions) => {
      const target = resolve(path);
      let model: Model | undefined;
      if (options.from !== undefined) {
        const ddl = options.from === '-' ? await readStdin() : await readDump(options.from);
        if (ddl === null) {
          process.exitCode = 1;
          return;
        }
        const imported = await importSide(ddl);
        if (imported === null) {
          process.exitCode = 1;
          return;
        }
        if (imported.diagnostics.length > 0) {
          process.stderr.write(
            formatDiagnostics('source', imported.diagnostics, options.verbose ?? false),
          );
        }
        if (hasErrors(imported.diagnostics)) {
          process.exitCode = 1;
          return;
        }
        model = imported.model;
      } else if (options.fromUrl !== undefined) {
        const uri = options.fromUrl;
        if (uri.trim() === '') {
          process.stderr.write('schemamill: --from-url requires a connection string\n');
          process.exitCode = 1;
          return;
        }

        let result: ReadResult<Model, Diagnostic>;
        try {
          result = await reader.introspect(uri);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`schemamill: catalog read failed: ${message}\n`);
          process.exitCode = 1;
          return;
        }

        process.stderr.write(
          formatDiagnostics('database', result.diagnostics, options.verbose === true),
        );
        if (hasErrors(result.diagnostics)) {
          process.exitCode = 1;
          return;
        }
        model = result.model;
      }

      const result =
        model === undefined ? await initWorkspace(target) : await initWorkspace(target, model);
      if (!result.ok) {
        process.stderr.write(`schemamill: ${result.diagnostic.message}\n`);
        process.exitCode = 1;
        return;
      }
      process.stdout.write(`Initialized workspace at ${result.root}\n`);
    });
}
