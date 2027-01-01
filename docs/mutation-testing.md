# Mutation testing

**Status:** drafted 2026-10-07 · rollout recorded 2026-12-16 · living document

The repo rule "a surviving mutation is an untested rule" was a manual promise: design briefs seeded mutations by hand (m1–m5) and reviewers repeated the exercise per slice. The mutation harness makes it repeatable. StrykerJS mutates a package's sources against that package's existing test suite; the report classifies every mutant, and the triage protocol below says what each classification requires.

The harness began with `@schemamill/core` and now covers every package: `@schemamill/postgres` and `@schemamill/cli` follow core's tap-runner shape, and `@schemamill/server` uses Stryker's built-in command runner under an explicit, human-accepted exception recorded below. It is deliberately **not** part of the required five-gate suite and never lengthens the `verify` matrix.

## Tool evaluation record

**Adopted: StrykerJS 10.0.0** with the plugins `@stryker-mutator/tap-runner@10.0.0` and `@stryker-mutator/typescript-checker@10.0.0` — all three pinned exactly as `@schemamill/core` devDependencies (Apache-2.0, ESM, `engines.node >=22`; StrykerJS 10.0.0 was released 2026-08-14). Plugin versions are pinned because upstream warns against mixing versions across the core and its plugins. CI runs the harness on Node 24 only: upstream tests Node 22 and 24, and Node 26 is untested there.

**Why the tap runner is the `node:test` path.** StrykerJS has no built-in runner for Node's test runner yet (upstream PR #6020 is pending), and its documented path for the task is `@stryker-mutator/tap-runner`: it invokes `node --test` with the TAP reporter, one process per test file, and records coverage per test file. That keeps the package's own suite as the oracle — no second test framework, no test-source changes.

**Alternatives ruled out.** StrykerJS's command runner is a blunt exit-code oracle: it cannot report which test file covered or failed a mutant, so every mutant reruns the whole suite with no coverage analysis — strictly inferior for this repo. **Scoped exception (server only).** `@schemamill/server` runs vitest, and no vitest Stryker runner plugin is locked, so its harness keeps the built-in command runner (`pnpm exec vitest run`) by the owner's D2 ruling on [#82](https://github.com/osama784/schemamill/issues/82) — accepting the per-file attribution trade-off rather than adding an unapproved dependency or dropping the package from scope. A seeded-kill falsification proves the command loads mutated sandbox code, so the leg is not vacuous; the owner recorded the trade-off knowingly, and this exception does not change the runner for core, postgres, or cli. `mutode` has been unmaintained since 2018. No other maintained TypeScript mutation-testing tool surfaced during evaluation.

## Commands

From the repo root:

- `pnpm mutation:core`, `pnpm mutation:postgres`, `pnpm mutation:cli`, `pnpm mutation:server` — the full run for one package: every in-scope source in `packages/<pkg>` is mutated against that package's suite. Each is `pnpm --filter @schemamill/<pkg> mutation`, i.e. `stryker run` in the package against `packages/<pkg>/stryker.config.mjs`. CI invokes exactly these commands. `mutation:cli` mutates only the in-process modules whose tests import their `src` siblings; the rest of its suite spawns the built binary and cannot observe a source mutant.
- `pnpm mutation:check` — core's scoped sanity check: `node --test scripts/mutation-sanity.test.mjs && node scripts/mutation-sanity.mjs` in `packages/core`. The test asserts the derived-config builder's pinned overrides; the script then asserts the committed config, runs a real Stryker run over one small anchor function, and asserts the report proves the wiring (see the anchor contract below). CI runs it before the full run. Every package exposes the same script as `pnpm --filter @schemamill/<pkg> mutation:check`; server's is a distinct command-runner contract, not a tap clone (see the residual table).

Both scripts also exist directly on each package as `mutation` and `mutation:check`. Reports land in `packages/<pkg>/reports/mutation/` (`mutation.json` for machines, `mutation.html` for a browser); the incremental cache is `packages/<pkg>/reports/stryker-incremental.json`; both are gitignored, and CI always runs cold. The scoped check writes its own report to `packages/<pkg>/reports/mutation/check.json`.

**Windows.** The scoped `pnpm mutation:check` is runnable on Windows. `packages/core/scripts/mutation-sanity.mjs` selects the pnpm launcher with a small exported `pnpmInvocation` helper: a JS `npm_execpath` runs through `process.execPath`, a native launcher path runs directly, `pnpm.cmd` with `shell: true` is the win32 fallback, and bare `pnpm` is the fallback elsewhere. The spawn site adds `windowsHide: true` so the child Stryker process does not open a console window. All four launch-selection branches are pinned by descriptor tests in `packages/core/scripts/mutation-sanity.test.mjs`; those tests prove launch selection, not a real spawn. This is the scoped sanity check only — the full `pnpm mutation:core` run (and the other packages' full runs) is unverified and unsupported on Windows, not a passing platform claim; Ubuntu CI remains its venue. The Windows shim covers launch selection for the sanity check, nothing more.

**Spawn timeout (D9 / #320).** Each scoped sanity script spawns Stryker with an explicit timeout so a hung run fails loudly instead of consuming the CI job's 60-minute budget. The default is 180,000 ms (3 minutes), environment-overridable with `MUTATION_SPAWN_TIMEOUT_MS`; a non-positive or non-integer override fails with a clear error rather than silently disabling the guard. The default is measured, not speculative: a scoped sanity run takes roughly 50 s on core and 78 s on postgres, so the earlier 30 s default false-failed on cold CI and Windows, while three minutes leaves headroom far below the job budget. This is the human's override of #320's speculative decline to add a timeout; the CI `timeout-minutes: 60` cap is unchanged.

**Memory-constrained machines.** Stryker's default concurrency is `cpuCount - 1` above four cores and `cpuCount` at four or fewer; on a small VM that is more Node processes than the machine can hold, and a full run can exhaust memory before it writes a report. The documented `pnpm mutation:core` invocation stays the CI contract, but local runs on constrained machines should cap the workers — from `packages/core`, `node_modules/.bin/stryker run --concurrency 2` — which also approximates CI wall-clock: GitHub's four-vCPU runner runs a concurrency of 4, split by the typescript checker into two checker and two test-runner processes. Observed 2026-10-07 on the 8 GiB / 20-vCPU WSL2 dev VM: two default-concurrency runs collapsed the host under memory pressure before a report was written; the same run at `--concurrency 2` finished in about 15 minutes. `pnpm mutation:check` now caps its derived config's `concurrency` at 2 for the same reason, so the cheap targeted audit cannot exhaust a constrained VM; a test asserts the cap unconditionally before the scoped Stryker run. `pnpm mutation:core` stays the documented CI contract and is unchanged.

## Scoping a run

A full run mutates every production source in the package. To work on one file or one function, scope the run rather than editing the config.

- **One file:** `--mutate 'src/diff.ts'` — a bare path is an ordinary glob.
- **Part of a file:** postfix the path with a mutation range, `:START-END`, 1-based and inclusive: `src/diff.ts:445-449`. A single line is `:N-N` — the hyphen is required; the column form `:startLine:startColumn-endLine:endColumn` exists but is rarely needed.
- **`--mutate` replaces the configured list**, so the config's `!src/**/*.test.ts` exclusion does not apply to that run: point it at production sources only.

From `packages/core`:

```sh
node_modules/.bin/stryker run --mutate 'src/diff.ts:445-449' --concurrency 2
```

`--concurrency 2` follows the memory guidance above; CI runs its own default.

**A 0-mutant run is a failure signal, not a pass.** A bare `src/diff.ts:445` — a line number without a range — is not a range: Stryker treats the whole string as a glob, warns `Glob pattern "src/diff.ts:445" did not result in any files`, instruments 0 mutants, and still exits 0. The line to read is `Instrumented N source file(s) with M mutant(s)` (or the report's mutant count); `N = 0` means nothing was tested. During #99 a bare `file:N` scope produced exactly this false green.

Probe a new scope with `--dryRunOnly` first: it instruments the range and runs the initial test suite without executing mutants, and writes no report.

A real scoped run uses the shared configuration, so it rewrites `reports/mutation/mutation.json` and `mutation.html`, and — because `incremental: true` — the incremental cache ends up holding only the scoped run's mutants, which makes the next full `pnpm mutation:core` run cold. When the numbers will be cited, use the derived-config pattern the sanity check uses: spread `stryker.config.mjs`, override `mutate`, set `incremental: false` and its own JSON report path.

The ranges above are snapshots: `src/diff.ts:445-449` is today's `sameOwner` body. After a refactor, re-check the lines (`sed -n '445,449p' src/diff.ts`) or let the sanity check derive the range for you — see `## The sanity-check anchor`.

## Configuration

Each package has its own `packages/<pkg>/stryker.config.mjs`; core's is the reference shape that both core commands share:

- `testRunner: "tap"` with explicit `plugins` and `packageManager: "pnpm"` — pnpm needs both declared explicitly, and the explicit plugin list keeps the pinned versions in charge.
- `mutate: ["src/**/*.ts", "!src/**/*.test.ts"]` — production sources only.
- `checkers: ["typescript"]` — a mutant that does not compile is reported as `CompileError`, not silently run.
- `coverageAnalysis: "perTest"`, `incremental: true`, `ignorePatterns: ["dist", "reports", ".stryker-tmp"]`.
- `thresholds: { high: 80, low: 60, break: null }` — **no score gate this slice**. A low score does not fail the run; survivors are triaged by the protocol below.
- Modest `timeoutMS`/`timeoutFactor` so a hung mutant cannot stall the job for long.

The other configs vary only where their runner forces it. Postgres and cli mirror core's tap shape (`testRunner: "tap"`, both pinned plugins, `coverageAnalysis: "perTest"`); cli narrows `mutate` to its in-process modules (`format.ts`, `json.ts`, `report.ts`, `run.ts`, `markdown.ts`) and pins `tap.testFiles` to the matching test files, because the rest of its suite spawns the built binary and cannot observe a source mutant. Server keeps the default command runner, pins only the compiler plugin (so tap-runner is never auto-loaded), sets `commandRunner.command` to `pnpm exec vitest run` with `symlinkNodeModules: false`, drops `coverageAnalysis`/`ignoreStatic`, and makes no `NoCoverage` claim. Every config keeps `thresholds.break: null` — the score gate stays deferred. Before any full run the workspace must be built once (`pnpm build`): the tap runner's checker and server's vitest both resolve workspace `dist`/`.d.ts` files.

**`ignoreStatic` is inert here.** With the tap runner, coverage is recorded per test file, and no mutant is ever classified as static (`totalCoverage.static` is always empty), so `ignoreStatic: true` currently does nothing and the static share is structurally zero. The real fallback trigger is different: if per-file coverage fan-out ever blows the runtime budget, drop `coverageAnalysis` to `"all"` — that makes a mutant run the whole suite, trading time for simplicity, and is the documented escape hatch.

## Reading a report

The JSON report lists every mutant with an `id`, `mutatorName`, source `location`, and `status`:

- **Killed** — a covering test failed on the mutant.
- **Survived** — tests ran but noticed nothing. Triage below.
- **NoCoverage** — no test reaches the mutant. In the scoped sanity check this fails the run; in a full run it is a coverage gap to fix first, because it makes the score meaningless for that spot.
- **CompileError** — the typescript checker rejected the mutant as non-compiling; it never runs. Not a survivor, and not a test kill either.
- **Timeout / RuntimeError** — the mutant made the suite hang or crash; each needs a look, but neither is silently ignored.
- **Ignored** — excluded by configuration.

## Attribution

The tap runner records one test per **file**: the report's `testFiles` object is keyed by test-file name; it maps each id to a test file, and every entry holds exactly one test. A mutant's `killedBy` is therefore a list of test-file ids — a survivor tells you which file to look in, not which assertion missed it.

The pinned Stryker CLI also offers `--testFiles <glob>` — honored by the `tap` runner — which limits a run to the matching test files, giving you a CLI-level handle on the same file-granular attribution the report records. To narrow a run to the one file your report says covers a survivor, from `packages/core`:

```sh
node_modules/.bin/stryker run --mutate 'src/diff.ts:445-449' --testFiles 'src/diff.test.ts' --concurrency 2
```

The report then holds only mutants from that source range exercised by that test file, so `killedBy` points at the file you already suspect; replay the mutant in place below to name the assertion. `--testFiles` does not change the report location or the incremental cache — use the derived-config pattern from §Scoping a run when the numbers will be cited. The cli config pins `tap.testFiles` in the committed config for the same reason (its dist-spawning tests cannot see source mutants); server's command runner has no per-file coverage attribution, so this recipe does not apply there — a named residual of the accepted trade-off.

To attribute a kill to a specific test, replay the mutant in place:

1. Record the file's hash: `sha256sum src/diff.ts` — the restore proof.
2. Apply the exact replacement the report records: same location, same text.
3. Run only the covering test file — `node --test src/diff.test.ts` — and read the failing case name.
4. Restore the file (`git checkout -- src/diff.ts`), then verify the hash and `git status` are clean.
5. Never commit the probe: the probe is evidence; the fix, if any, is its own test commit.

A copy outside the repo does not work for this: the test imports its sibling module, so a scratch copy is never loaded and the probe passes vacuously. #99 ran this replay for twelve survivors and attributed each to its own test row.

## CI shape

`.github/workflows/mutation.yml` is a separate, budget-conscious workflow — never a required check:

- **Triggers:** pull requests into `dev` or `main` touching any of the four explicit path entries `packages/core/**`, `packages/postgres/**`, `packages/cli/**`, `packages/server/**` (the root manifests, lockfile, or the workflow itself also trigger); `workflow_dispatch`; and a weekly `schedule` (Mondays 06:00 UTC). Three explicit package entries are used rather than a brace-glob, which matches nothing on GitHub. The schedule and dispatch triggers arm only once the file is on the default branch (`main`); a PR runs its own copy of the workflow before that.
- **Jobs:** one path-filtered job per package — `mutation (core)`, `mutation (postgres)`, `mutation (cli)`, `mutation (server)` — not a matrix, so one package cannot mask another. Each is on `ubuntu-24.04`, Node 24, `timeout-minutes: 60`, and runs `pnpm install --frozen-lockfile`; postgres, cli, and server add one `pnpm build` before the sanity check so the checker and vitest resolve workspace `dist`/`.d.ts` files. Then each runs its scoped `mutation:check` and full `mutation:<pkg>` command. The workflow is deliberately not a required check; branch protection does not require it, so a path-filtered check may sit Pending without blocking a merge (confirmed on #82).
- **Artifacts:** each job asserts its report exists and is non-empty on the success path, then uploads `packages/<pkg>/reports/` with `if: always()` — as `mutation-report` (core), `mutation-report-postgres`, `mutation-report-cli`, or `mutation-report-server` — retained 14 days. The `if: always()` condition keeps reports from completed runs available for survivor dispositions; a failure-only upload would discard exactly the reports reviewers need. `if-no-files-found: warn` keeps a pre-report failure from being masked by an upload failure.
- **Tighten later:** the 60-minute timeout is a stated budget, not a measurement; the first full run's wall-clock is recorded on the slice's tracker issue, and the timeout tightens from that evidence.

### Recorded CI diagnosis (2026-11-26)

The 2026-11-26 `mutation (core)` job was not deadlocked. Step-level records for run `45868967347` / job `140079078921` show setup ending at 17:35:45Z and one `Full mutation run` step running continuously from 17:35:45Z to 18:05:44Z and succeeding in 29m58s. The check-run record (`output: {title: null, summary: null, text: null}`) carried no title, summary, or text, which explains why the Checks view offered no log/details blob while live job logs existed — the symptom was an empty check-run summary, not a stalled process. Later `mutation (core)` jobs on #303, #306, and #313 were `cancelled` by the `timeout-minutes: 60` budget at 70–98% progress across those jobs as mutant counts grew from 4219 to 6724: budget exhaustion, not a deadlock.

No deadlock was reproduced, so no workflow change was made on the strength of it. The scoped-run spawn timeout added later (#320, default 180 s) is a hang guard, not a deadlock fix; it is documented in §Commands. Shortening a full run and adding a score gate stay deferred — [#82](https://github.com/osama784/schemamill/issues/82) recorded the rollout, not a gate.

## Survivor triage

Every survivor gets exactly one disposition:

1. **Real gap → kill it with a test.** If a test *should* assert the mutated behavior, add that test. Keep the addition bounded (guidance: ≤ ~10 tests); a survivor that needs more than that is a follow-up, not a drive-by.
2. **Provably equivalent or deliberately out of scope → record it with the reason.** A mutant is equivalent when the change cannot alter observable behavior; it is out of scope when it belongs to a deferred slice or to code this harness is not chartered to guard. Neither is a failure, but silence is.
3. **NoCoverage → treat as a gap.** Add the test that reaches the code, or name the untested surface as a follow-up.

**Where the record lives:** dispositions are a comment on the GitHub issue or PR that owns the run, linking the run's artifact or report — GitHub is the durable record. For this first slice that is issue #52. For a future scheduled run that finds survivors, the run parses its artifact and opens a follow-up issue with the disposition list. A real gap's fix lands as its own change; the record is what makes an equivalence reviewable later.

**No score gate this slice.** The mutation score is a signal, not a required check. Adding per-package thresholds and ratchets is deferred until a baseline is trustworthy.

## The sanity-check anchor

`pnpm mutation:check` anchors on `src/diff.ts:sameOwner` — a small, stable, fully covered helper whose mutants are cheap and deterministic. The script's `ANCHOR` constant holds the function name; the line range is derived from the source at runtime, so moving the function within `src/diff.ts` is harmless (moving it to another file also requires re-aiming `SOURCE_FILE`), but **renaming or removing it requires re-aiming `ANCHOR`**. Every failure message from the script repeats that contract, and the script pins `EqualityOperator` as a mutator observed killed across consecutive runs; if Stryker's mutator inventory changes, re-run, re-pin another killed mutator, and update the script.

The check fails when: the committed config stops declaring the tap runner, the pinned plugins, or the pnpm package manager; the anchor cannot be found; the scoped run fails; the report has no mutants, any `NoCoverage`, no kill, or lacks the pinned mutator. Server's sanity deliberately does not use this tap contract — see the residual table.

## Rollout status and residuals

The rollout on [#82](https://github.com/osama784/schemamill/issues/82) wired postgres and cli to core's tap harness and server to the command runner. Per-package baselines are recorded on that tracker issue with their actual completion state; a cancelled run is never reported as a green baseline. The score-gate deferral (§Survivor triage) and the survivor-triage protocol are unchanged.

| Residual | Disposition | Evidence / reason |
| --- | --- | --- |
| C1 — bare `pnpm` spawn on Windows | Covered (already shipped) | #320 added the portable `pnpmInvocation` shim in `mutation-sanity.mjs`; every package's launch-selection branches are pinned by descriptor tests. No duplicate work in this rollout. |
| C2 — generic survivors lack operator context in `fail()` | Recorded as covered | The seeded sanity run asserts one known kill, so the only operator-naming path is the pinned-mutator check, whose failure prints the observed `killedNames`. Generic survivors are not part of a sanity check, so there is no generic-survivor `fail()` to decorate; the in-place replay in §Attribution is the diagnostic tool. |
| D9 — explicit spawn timeout | Implemented | Default 180,000 ms, `MUTATION_SPAWN_TIMEOUT_MS` override; measured rationale in §Commands. Human override of #320's speculative decline; CI's 60-minute cap unchanged. |
| Windows full runs | Named residual — unverified / unsupported | The shim covers the scoped sanity check only. Full runs remain Ubuntu CI's venue; no Windows full-run claim is made. |
| Server baseline | Scaffold-only, low value | `packages/server/src` holds only `main.ts` and `app.module.ts` with smoke-level coverage; no behavioral kill is claimed, no new behavioral server tests were added, and the config plus sanity pin exist solely to exercise the ruled-in command-runner path. Survivors are disposed with that reason, not by killing scaffold gaps. |
| Cancellation of a full run | Policy, not a pass | Record partial mutant counts, the cancellation point, and a named follow-up on the tracker; never claim a green baseline from a cancelled run. |

## Deferred

Named for the slices that own them, never silent:

- **Per-package gates** — mutation scores as required gates, with thresholds and ratchets, once a baseline is trustworthy; every config still has `thresholds.break: null` for this reason.
- **Native `node:test` runner** — adopt StrykerJS's first-party runner when upstream PR #6020 lands.
- **Native vitest runner / per-file attribution for server** — a vitest Stryker runner would retire the command-runner exception and restore file-level attribution; none is locked today.
- **PR-scoped changed-files runs** — mutate only what a PR touched, once report consumption justifies it.
- **Performance tuning** — sharding, per-mutant timeouts, and anything to shorten a full run beyond the 60-minute budget.
- **Windows full runs** — the scoped sanity check is portable; full runs remain unsupported off Ubuntu CI.
- **Schedule activation pre-release** — the weekly schedule does not arm until this workflow is on the default branch.
