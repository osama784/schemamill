// StrykerJS configuration for @schemamill/cli (see docs/mutation-testing.md).
//
// The tap runner drives the package's existing `node:test` suite: one process per test file,
// coverage recorded per test file, so no mutant is ever classified static. `ignoreStatic` is
// therefore inert here; if per-file coverage fan-out ever blows the runtime budget, drop
// `coverageAnalysis` to "all" instead.
//
// Unlike core/postgres, part of the CLI suite spawns the built `dist/index.js` binary, so a
// mutant in a command module would never be loaded by those tests: instrumenting it would be
// vacuous. The mutate scope is therefore restricted to the in-process modules whose tests
// import their `src` siblings directly. The dist-covered command surface is a named residual.
export default {
  testRunner: 'tap',
  plugins: ['@stryker-mutator/tap-runner', '@stryker-mutator/typescript-checker'],
  packageManager: 'pnpm',
  mutate: ['src/format.ts', 'src/json.ts', 'src/report.ts', 'src/run.ts', 'src/markdown.ts'],
  // The rest of the CLI suite spawns the built `dist/index.js` binary (goldens.test.ts,
  // cli.test.ts, introspect-live.test.ts). `dist` is not copied into Stryker's sandbox, so those
  // tests cannot run here — and, loading `dist`, they could not observe a `src` mutant anyway.
  // Run only the in-process test files that import their `src` siblings directly, matching the
  // mutate scope above.
  tap: {
    testFiles: [
      'src/format.test.ts',
      'src/json.test.ts',
      'src/report.test.ts',
      'src/run.test.ts',
      'src/markdown.test.ts',
    ],
  },
  checkers: ['typescript'],
  coverageAnalysis: 'perTest',
  ignoreStatic: true,
  reporters: ['clear-text', 'progress', 'json', 'html'],
  thresholds: { high: 80, low: 60, break: null },
  timeoutMS: 10000,
  timeoutFactor: 2,
  incremental: true,
  ignorePatterns: ['dist', 'reports', '.stryker-tmp'],
};
