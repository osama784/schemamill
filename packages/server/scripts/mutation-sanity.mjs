// Scoped mutation-testing sanity check for @schemamill/server (see docs/mutation-testing.md).
//
// This is a DISTINCT contract, not a clone of core/postgres/cli: server's vitest suite is driven by
// Stryker's default `command` runner, which cannot do coverage analysis, so there is no `NoCoverage`
// assertion and no tap-runner pin. Instead the check asserts the committed config wires the sandbox-
// local command (`pnpm exec vitest run`) and the compiler plugin, then proves that command actually
// loads mutated sandbox code with a seeded-kill falsification: a temporary BooleanLiteral probe in
// `src/app.module.ts` is mutated by Stryker to `false`, which makes vitest throw at import time; the
// JSON report must show that seed Killed, and the source is restored byte-exactly (hash-verified).
//
// The server suite is scaffold-only (B1: `main.ts` + `app.module.ts`, two smoke tests), so this is
// an explicitly low-value baseline. The seeded failure is the kill evidence — no natural behavioral
// kill is claimed and no new behavioral server tests are added in this slice.
//
// Build precondition: run `pnpm build` once from the repo root before this check so vitest can
// resolve the built `@schemamill/core` / `@schemamill/postgres` dist from the sandbox.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path, { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SOURCE_FILE = 'src/app.module.ts';
const EXPECTED_COMMAND = 'pnpm exec vitest run';
const COMPILER_PLUGIN = '@stryker-mutator/typescript-checker';
const TAP_PLUGIN = '@stryker-mutator/tap-runner';
// The seeded probe's pinned mutator: `const SANITY_SEED = true` -> `false` throws at module load.
const PINNED_MUTATOR = 'BooleanLiteral';

// Temporary, self-contained probe. Restored byte-exactly after the scoped run; never committed.
const SEED_SOURCE = [
  "import { Module } from '@nestjs/common';",
  '',
  '@Module({})',
  'export class AppModule {}',
  '',
  '// Seeded kill probe for scripts/mutation-sanity.mjs — temporary, restored byte-exactly.',
  'const SANITY_SEED = true;',
  'if (!SANITY_SEED) {',
  "  throw new Error('seeded mutant was loaded by the command runner');",
  '}',
  '',
].join('\n');
const SEED_LINE =
  SEED_SOURCE.split('\n').findIndex((line) => line.includes('const SANITY_SEED')) + 1;

const REPORT_RELATIVE_PATH = path.posix.join('reports', 'mutation', 'check.json');
const DERIVED_CONFIG_RELATIVE_PATH = path.posix.join('reports', 'mutation-check.config.mjs');

const packageRoot = path.resolve(import.meta.dirname, '..');
const sourcePath = path.join(packageRoot, SOURCE_FILE);
const configPath = path.join(packageRoot, 'stryker.config.mjs');
const derivedConfigPath = path.join(packageRoot, DERIVED_CONFIG_RELATIVE_PATH);
const reportPath = path.join(packageRoot, REPORT_RELATIVE_PATH);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Fail with the contract and the other load-bearing guards, then exit non-zero. Call only when no
 * temporary source mutation is outstanding, or from the post-restore failure path.
 */
function fail(context, message) {
  console.error(`mutation-sanity: FAIL — ${context}: ${message}`);
  console.error(
    'mutation-sanity: contract: commandRunner.command = "pnpm exec vitest run" (sandbox-local), ' +
      'pinned compiler plugin, no tap runner, no coverage-analysis claim, thresholds.break null.',
  );
  console.error(
    'mutation-sanity: also asserts: seeded BooleanLiteral kill at src/app.module.ts:' +
      `${SEED_LINE}, byte-exact hash-verified restore, concurrency cap 2, pnpmInvocation shim.`,
  );
  process.exit(1);
}

/**
 * Return the committed-config contract violations. Pure so the distinct server contract can be
 * unit-tested without a Stryker run; an empty array means the wiring this check relies on is intact.
 *
 * @param {object} config the committed Stryker config
 * @returns {string[]} human-readable violations
 */
export function configContractErrors(config) {
  const errors = [];
  const commandRunner = config?.commandRunner;
  if (
    commandRunner === null ||
    typeof commandRunner !== 'object' ||
    commandRunner.command !== EXPECTED_COMMAND
  ) {
    errors.push(
      `commandRunner.command must be "${EXPECTED_COMMAND}", found ${JSON.stringify(commandRunner?.command)}`,
    );
  }
  const plugins = Array.isArray(config?.plugins) ? config.plugins : [];
  if (!plugins.includes(COMPILER_PLUGIN)) {
    errors.push(`plugins must pin ${COMPILER_PLUGIN}`);
  }
  if (plugins.includes(TAP_PLUGIN)) {
    errors.push(`plugins must not include ${TAP_PLUGIN} (no tap runner on the command path)`);
  }
  if (config?.testRunner !== undefined && config.testRunner !== 'command') {
    errors.push(
      `testRunner must stay the default "command", found ${JSON.stringify(config.testRunner)}`,
    );
  }
  // The command runner is a blunt exit-code oracle: it declares no coverage analysis, so no
  // per-test/NoCoverage claim may be encoded here.
  for (const key of ['coverageAnalysis', 'perTest', 'ignoreStatic']) {
    if (config?.[key] !== undefined) {
      errors.push(`${key} must be absent (the command runner cannot do coverage analysis)`);
    }
  }
  if (config?.thresholds?.break !== null) {
    errors.push(
      'thresholds.break must be null (score gates deferred until baselines are trustworthy)',
    );
  }
  // Load-bearing sandbox precondition: a node_modules junction breaks pnpm's relative symlinks.
  if (config?.symlinkNodeModules !== false) {
    errors.push('symlinkNodeModules must be false so pnpm exec vitest resolves in the sandbox');
  }
  return errors;
}

/**
 * Build the self-contained derived config for the scoped run: the committed config spread with the
 * scoped overrides. `concurrency` is pinned at 2 so the targeted audit cannot exhaust a
 * memory-constrained VM (see docs/mutation-testing.md); `pnpm mutation:server` is unchanged.
 *
 * @param {object} config the committed Stryker config
 * @param {{ mutateScope: string, reportRelativePath: string }} options
 * @returns {object} the derived config
 */
export function buildDerivedConfig(config, { mutateScope, reportRelativePath }) {
  return {
    ...config,
    reporters: ['json'],
    jsonReporter: { fileName: reportRelativePath },
    mutate: [mutateScope],
    incremental: false,
    concurrency: 2,
  };
}

/**
 * Choose how to launch pnpm, mirroring the four branches of
 * `.github/scripts/release-check.mjs:165-179`: a JS `npm_execpath` runs via `process.execPath`,
 * a native launcher runs directly, then the platform's launcher binary is the fallback.
 * @param {string[]} args
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [context]
 */
export function pnpmInvocation(args, { platform = process.platform, env = process.env } = {}) {
  const launcher = env.npm_execpath;
  if (launcher) {
    if (/\.(?:c|m)?js$/i.test(launcher)) {
      return { command: process.execPath, args: [launcher, ...args], options: {} };
    }
    return { command: launcher, args: [...args], options: {} };
  }
  if (platform === 'win32') {
    return { command: 'pnpm.cmd', args: [...args], options: { shell: true } };
  }
  return { command: 'pnpm', args: [...args], options: {} };
}

// A hung scoped Stryker run must fail loudly instead of consuming the CI job's whole 60-minute
// budget. The 180000 ms (3-minute) default is measured, not speculative: scoped sanity takes
// ~50 s on core and ~78 s on postgres, so the old 30 s default false-failed on cold CI/Windows;
// 3 minutes leaves headroom while staying far below the 60-minute job budget.
// MUTATION_SPAWN_TIMEOUT_MS is the human override (see docs/mutation-testing.md).
const DEFAULT_SPAWN_TIMEOUT_MS = 180000;

/**
 * Read the Stryker spawn timeout in milliseconds. An invalid override throws rather than
 * silently disabling the guard; the caller routes that error through fail().
 * @param {Record<string, string | undefined>} [env]
 * @returns {number} a positive integer timeout in milliseconds
 */
export function spawnTimeoutMs(env = process.env) {
  const raw = env.MUTATION_SPAWN_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_SPAWN_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `MUTATION_SPAWN_TIMEOUT_MS must be a positive integer, found ${JSON.stringify(raw)}`,
    );
  }
  return parsed;
}

async function main() {
  // (a) The committed config declares the wiring this check depends on.
  const configModule = await import(pathToFileURL(configPath).href);
  const violations = configContractErrors(configModule.default);
  if (violations.length > 0) {
    fail('config', violations.join('; '));
  }

  // (b) Write the self-contained derived config: the committed config plus scoped overrides.
  const derivedConfig = buildDerivedConfig(configModule.default, {
    mutateScope: SOURCE_FILE,
    reportRelativePath: REPORT_RELATIVE_PATH,
  });
  mkdirSync(path.dirname(derivedConfigPath), { recursive: true });
  writeFileSync(
    derivedConfigPath,
    `// Generated by scripts/mutation-sanity.mjs — do not edit.\nexport default ${JSON.stringify(derivedConfig, null, 2)};\n`,
  );
  rmSync(reportPath, { force: true });

  // Resolve the spawn timeout before the seeded probe: an invalid override must fail outside the
  // try, so it is not misreported as a seeded-kill failure.
  let spawnTimeout;
  try {
    spawnTimeout = spawnTimeoutMs();
  } catch (error) {
    fail('spawn timeout', error.message);
  }

  // (c) Seeded-kill falsification. Never call fail() inside the try: process.exit skips finally.
  const originalBytes = readFileSync(sourcePath);
  const beforeHash = sha256(originalBytes);
  let failure = null;
  let report = null;
  try {
    writeFileSync(sourcePath, SEED_SOURCE);
    console.error(
      `mutation-sanity: seeded probe at ${SOURCE_FILE}:${SEED_LINE} (SANITY_SEED true→false)`,
    );
    console.error('mutation-sanity: running the scoped Stryker mutation run (json reporter)…');
    const invocation = pnpmInvocation([
      'exec',
      'stryker',
      'run',
      DERIVED_CONFIG_RELATIVE_PATH,
      '--force',
    ]);
    const run = spawnSync(invocation.command, invocation.args, {
      cwd: packageRoot,
      stdio: 'inherit',
      windowsHide: true,
      timeout: spawnTimeout,
      ...invocation.options,
    });
    if (run.error !== undefined || run.status !== 0) {
      const reason = run.error !== undefined ? run.error.message : `exit status ${run.status}`;
      throw new Error(`the scoped Stryker run failed (${reason})`);
    }
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch (error) {
      throw new Error(`could not read ${REPORT_RELATIVE_PATH}: ${error.message}`, { cause: error });
    }
    const mutants = Object.values(report.files ?? {}).flatMap((file) => file.mutants ?? []);
    if (mutants.length === 0) {
      throw new Error(`no mutants reported in scope ${SOURCE_FILE}`);
    }
    const seededKills = mutants.filter(
      (mutant) =>
        mutant.status === 'Killed' &&
        mutant.mutatorName === PINNED_MUTATOR &&
        mutant.location?.start?.line === SEED_LINE &&
        mutant.replacement === 'false',
    );
    if (seededKills.length === 0) {
      const killed = mutants.filter((mutant) => mutant.status === 'Killed');
      throw new Error(
        `seeded kill absent: no ${PINNED_MUTATOR} true→false mutant at ${SOURCE_FILE}:${SEED_LINE} ` +
          `is Killed (${killed.length} of ${mutants.length} mutants killed); the command did not ` +
          'load mutated sandbox code',
      );
    }
  } catch (error) {
    failure = { context: 'seeded-kill', message: error.message };
  } finally {
    // Restore byte-exactly and verify the hash even when the run failed.
    writeFileSync(sourcePath, originalBytes);
    const afterHash = sha256(readFileSync(sourcePath));
    if (afterHash !== beforeHash) {
      failure = {
        context: 'restore',
        message: `${SOURCE_FILE} hash mismatch after restore: ${beforeHash} -> ${afterHash}`,
      };
    }
  }

  if (failure !== null) {
    fail(failure.context, failure.message);
  }

  const mutants = Object.values(report.files ?? {}).flatMap((file) => file.mutants ?? []);
  const killed = mutants.filter((mutant) => mutant.status === 'Killed').length;
  console.error(
    `mutation-sanity: seeded-kill OK — ${PINNED_MUTATOR} at ${SOURCE_FILE}:${SEED_LINE} ` +
      `(true→false) was Killed by "${EXPECTED_COMMAND}": ${killed}/${mutants.length} mutants killed; ` +
      'the command loads mutated sandbox code.',
  );
  console.error(
    `mutation-sanity: OK — scaffold-only low-value baseline (no natural behavioral kill claimed); ` +
      `${SOURCE_FILE} restored byte-exactly (sha256 ${beforeHash}).`,
  );
}

if (
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  await main();
}
