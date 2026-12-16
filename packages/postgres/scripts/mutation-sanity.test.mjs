import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildDerivedConfig, pnpmInvocation, spawnTimeoutMs } from './mutation-sanity.mjs';

const REPORT_PATH = 'reports/mutation/check.json';
const MUTATE_SCOPE = 'src/catalog.ts:2262-2292';

// Every overridden key carries a value contrary to what the builder pins, so each assertion is
// falsifiable: the builder must replace the caller's value, not merely preserve it.
const STAND_IN_CONFIG = {
  testRunner: 'tap',
  concurrency: 8,
  reporters: ['html'],
  incremental: true,
  jsonReporter: { fileName: 'reports/mutation/caller.json' },
};

test('buildDerivedConfig pins the scoped overrides and caps concurrency at 2', () => {
  const derived = buildDerivedConfig(STAND_IN_CONFIG, {
    mutateScope: MUTATE_SCOPE,
    reportRelativePath: REPORT_PATH,
  });

  assert.equal(derived.concurrency, 2, 'caller concurrency must be overridden by the cap');
  assert.deepEqual(derived.reporters, ['json']);
  assert.equal(derived.incremental, false);
  assert.deepEqual(derived.mutate, [MUTATE_SCOPE]);
  assert.equal(derived.jsonReporter.fileName, REPORT_PATH);
  // Non-overridden config is carried through by the spread.
  assert.equal(derived.testRunner, 'tap');
});

test('buildDerivedConfig overrides a caller-supplied concurrency unconditionally', () => {
  const derived = buildDerivedConfig(
    { concurrency: 8 },
    {
      mutateScope: MUTATE_SCOPE,
      reportRelativePath: REPORT_PATH,
    },
  );

  assert.equal(derived.concurrency, 2);
});

// Descriptor parity with .github/scripts/release-check.mjs:165-179 — the launch selection is
// pinned here, while windowsHide stays at the spawn site (release-check.mjs:192).
test('pnpmInvocation on win32 uses process.execPath for a JS npm_execpath launcher', () => {
  const invocation = pnpmInvocation(['build'], {
    platform: 'win32',
    env: { npm_execpath: '/pnpm.cjs' },
  });
  assert.deepEqual(invocation, {
    command: process.execPath,
    args: ['/pnpm.cjs', 'build'],
    options: {},
  });
  assert.equal('windowsHide' in invocation.options, false);
});

test('pnpmInvocation on win32 uses a native npm_execpath launcher directly', () => {
  const invocation = pnpmInvocation(['build'], {
    platform: 'win32',
    env: { npm_execpath: 'C:\\pnpm\\pnpm.exe' },
  });
  assert.deepEqual(invocation, {
    command: 'C:\\pnpm\\pnpm.exe',
    args: ['build'],
    options: {},
  });
  assert.equal('windowsHide' in invocation.options, false);
});

test('pnpmInvocation on win32 falls back to pnpm.cmd with shell', () => {
  const invocation = pnpmInvocation(['lint'], { platform: 'win32', env: {} });
  assert.deepEqual(invocation, {
    command: 'pnpm.cmd',
    args: ['lint'],
    options: { shell: true },
  });
  assert.equal('windowsHide' in invocation.options, false);
});

test('pnpmInvocation off Windows falls back to bare pnpm without shell', () => {
  const invocation = pnpmInvocation(['lint'], { platform: 'linux', env: {} });
  assert.deepEqual(invocation, {
    command: 'pnpm',
    args: ['lint'],
    options: {},
  });
  assert.equal('windowsHide' in invocation.options, false);
});

// D9 (#320): an explicit spawn timeout with a clear failure on a bad override. The timeout lives
// in the spawn options at the call site, so the pnpmInvocation descriptors and windowsHide
// placement stay untouched.
test('spawnTimeoutMs defaults to 180000 when the override is unset or empty', () => {
  assert.equal(spawnTimeoutMs({}), 180000);
  assert.equal(spawnTimeoutMs({ MUTATION_SPAWN_TIMEOUT_MS: undefined }), 180000);
  assert.equal(spawnTimeoutMs({ MUTATION_SPAWN_TIMEOUT_MS: '' }), 180000);
});

test('spawnTimeoutMs honors a positive integer override', () => {
  assert.equal(spawnTimeoutMs({ MUTATION_SPAWN_TIMEOUT_MS: '45000' }), 45000);
  assert.equal(spawnTimeoutMs({ MUTATION_SPAWN_TIMEOUT_MS: '1000' }), 1000);
});

test('spawnTimeoutMs rejects non-positive, fractional, and non-numeric overrides', () => {
  for (const value of ['0', '-1', '1.5', 'abc', 'Infinity', '9007199254740993']) {
    assert.throws(
      () => spawnTimeoutMs({ MUTATION_SPAWN_TIMEOUT_MS: value }),
      /MUTATION_SPAWN_TIMEOUT_MS must be a positive integer/,
      `expected ${value} to be rejected`,
    );
  }
});
