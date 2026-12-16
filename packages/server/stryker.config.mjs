// StrykerJS configuration for @schemamill/server (see docs/mutation-testing.md).
//
// Server uses vitest and no vitest Stryker runner plugin is locked. Per the owner's D2 ruling this
// config leaves `testRunner` at its default `command` runner (no new dependency) and pins only the
// compiler plugin explicitly, so the tap runner is never auto-loaded alongside it. The command
// runner is a "blunt exit-code oracle" with no per-file coverage attribution (guide :15) — a
// deliberate, scoped exception for server only; no `coverageAnalysis`/`perTest`, no `ignoreStatic`,
// and the sanity check makes no `NoCoverage` claim.
//
// The command is sandbox-local. Stryker copies `src`, `test`, `package.json` and
// `vitest.config.ts` into `.stryker-tmp/sandbox-*`, then runs this command from that sandbox, so
// vitest loads the mutated sandbox sources. Do NOT substitute `pnpm --filter @schemamill/server
// test`: that re-resolves the real workspace package and would mutate nothing (a vacuous leg).
//
// Build precondition: run `pnpm build` once from the repo root before any mutation run. The
// server's ordinary `test` script builds core + postgres first because its tests import their
// `dist`; this command runner does not, so those workspace dependencies must already be built for
// vitest to resolve `@schemamill/core` and `@schemamill/postgres` from the sandbox.
//
// `symlinkNodeModules` is off: on this pnpm workspace a junction at the sandbox's `node_modules`
// makes pnpm's package-relative dependency symlinks (e.g. `vitest`) resolve one directory too
// shallow, so `pnpm exec vitest` dies with MODULE_NOT_FOUND on a cold sandbox. With it off, Node
// and pnpm walk up from the sandbox to the real `packages/server/node_modules`, while source and
// test files still come from the sandbox — which is what the seeded-kill check falsifies.
//
// `thresholds.break` is null: per-package score gates are deferred until baselines are trustworthy.
export default {
  plugins: ['@stryker-mutator/typescript-checker'],
  packageManager: 'pnpm',
  commandRunner: { command: 'pnpm exec vitest run' },
  mutate: ['src/**/*.ts', '!src/**/*.test.ts'],
  checkers: ['typescript'],
  reporters: ['clear-text', 'progress', 'json', 'html'],
  thresholds: { high: 80, low: 60, break: null },
  timeoutMS: 10000,
  timeoutFactor: 2,
  incremental: true,
  symlinkNodeModules: false,
  ignorePatterns: ['dist', 'reports', '.stryker-tmp'],
};
