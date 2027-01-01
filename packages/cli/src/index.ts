#!/usr/bin/env node
/**
 * The `schemamill` command-line entry point.
 *
 * Assembles the program and hands it to Commander: each command's wiring lives in its own
 * module (`compare.ts`, `export.ts`, `init.ts`, `introspect.ts`, `plan.ts`), shared read/import/
 * diagnostic plumbing in `run.ts`, and the pure human formatting in `format.ts`. Exit codes are set
 * through `process.exitCode`, so buffered output always flushes before the process ends.
 */
import { version } from '@schemamill/core';
import { Command } from 'commander';

import { registerCompare } from './compare.ts';
import { registerExport } from './export.ts';
import { registerInit } from './init.ts';
import { registerIntrospect } from './introspect.ts';
import { registerPlan } from './plan.ts';
import { registerReport } from './report.ts';

const program = new Command();

program
  .name('schemamill')
  .description('A local-first studio for database schemas.')
  .version(version);

registerCompare(program);
registerExport(program);
registerInit(program);
registerIntrospect(program);
registerPlan(program);
registerReport(program);

await program.parseAsync(process.argv);
