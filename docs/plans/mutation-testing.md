# Mutation-testing harness — scoped to core, CI-gated

**Status:** built with rollout · **Last updated:** 2026-12-16

Issue #37's triage found that the repo had no mutation-testing harness: design briefs hand-rolled mutation seeds (m1–m5), recorded survival checks in issue comments, and relied on reviewers to repeat the exercise per slice. That did not scale — later slices never re-checked earlier rules — and it left repo discipline's "a surviving mutation is an untested rule" a manual promise instead of a gate. This slice evaluated and wired a mutation-testing tool for TypeScript — StrykerJS was the presumed candidate, evaluated rather than assumed — scoped to `packages/core` first, with a budget-conscious CI job and a written triage process for survivors. It shipped in [#52](https://github.com/osama784/schemamill/issues/52) (merge commit `9cef780`). The operating guide is [`docs/mutation-testing.md`](../mutation-testing.md): tool evaluation record, the `pnpm mutation:core` and `pnpm mutation:check` commands, the shared config, the CI shape, the survivor-triage protocol, and the sanity-check anchor all live there and are not duplicated here.

The rollout on [#82](https://github.com/osama784/schemamill/issues/82) extended the harness to the other packages: postgres and cli use core's tap-runner shape (cli scoped to its in-process modules because its remaining suite spawns the built binary), and server uses Stryker's built-in command runner (`pnpm exec vitest run`) under the owner's accepted attribution trade-off, with a seeded-kill proving the command loads mutated sandbox code. Root `pnpm mutation:postgres|cli|server` commands and per-package CI jobs were added; report uploads use `if: always()`, and each scoped sanity check takes an explicit spawn timeout (default 180 s, `MUTATION_SPAWN_TIMEOUT_MS` override). The score-gate deferral was confirmed as intended, full-run Windows behavior stays an unverified residual, and native runners remain deferred. Baselines and survivor dispositions for the new packages are recorded on that tracker issue with their actual completion state; no cancelled run is claimed as a green baseline. The guide carries the commands, CI shape, and residual table — nothing here duplicates them.

## Goal

One documented command mutates `packages/core` against its existing `node:test` suite, produces a report, and runs in CI on a bounded schedule without lengthening the required per-PR gate matrix; surviving mutations have a written triage rule.

## Scope

**In:**

- Evaluation of at least one ready candidate (StrykerJS with a TypeScript runner against the repo's `node --test` suite) against: compatibility with `node --test` and the existing TS sources, incremental or changed-files support, report formats, and measured runtime on `packages/core`.
- Configuration scoped to `packages/core` sources with the package's own test suite as the runner — core is the semantic heart and the cheapest first target.
- A budget-conscious CI integration: a scheduled workflow and/or a path-filtered job, never an unconditional per-PR gate; the report is published as an artifact, the run has a stated timeout, and the required `verify` matrix is untouched.
- Documented triage: how to read a report; when a survivor is a real gap (kill it with a test) versus provably equivalent or deliberately out of scope (record it, with the reason, where the record lives).
- A seeded-mutation sanity check: an intentionally introduced mutation of a known-tested core rule is caught by the harness, mirroring the m1–m5 pattern the briefs use by hand — the wiring is load-bearing.

**Out, named — never silent:** mutating or gating the other packages; adding a mutation gate to the default five-gate suite; exotic mutator operators and runtime optimization beyond the first budget.

## Acceptance

- The chosen tool runs against `packages/core` through a documented repo command and produces a report; that command is exactly what CI invokes.
- The seeded mutation is caught, and disabling the harness wiring fails that check.
- The triage protocol is written down in the repo, including where survivors and their dispositions are recorded.
- CI cost is bounded: the job is scheduled and/or path-filtered and does not lengthen the required `verify` matrix; `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm format:check` stay green.

## Done means

- A first full run's report and wall-clock runtime are recorded on the slice's tracker issue, with triage dispositions for the survivors that run found — [#52](https://github.com/osama784/schemamill/issues/52) carries the run (90.03% of 1,559 mutants), and the remaining named gaps are tracked in [#67](https://github.com/osama784/schemamill/issues/67).
- The harness command and the CI job are committed; the five gates pass from the repo root.

## Deferred

Named for the slices that own them, never silent — the guide's [`§Deferred`](../mutation-testing.md#deferred) is the live list, and these are the slice-owned subset:

- **Repo-wide rollout** — landed on [#82](https://github.com/osama784/schemamill/issues/82): postgres/cli/server configs, per-package commands and CI jobs, and a seeded-kill proving server loads mutated sandbox code. Server's baseline is scaffold-only and low-value, with no behavioral kill claimed.
- **Per-package gates** — mutation scores as required per-package gates, with thresholds and ratchets, once a baseline is trustworthy; every config keeps `thresholds.break: null`.
- **Native `node:test` runner** — adopt StrykerJS's first-party runner when upstream PR #6020 lands.
- **Native vitest runner / per-file attribution for server** — the named residual of the accepted command-runner trade-off.
- **PR-scoped changed-files runs** — mutate only what a PR touched, once report consumption justifies it.
- **Performance tuning** — sharding, per-mutant timeouts, and any effort to shorten a full run beyond the 60-minute budget.
- **Windows full runs** — the scoped sanity check is portable; full runs remain unsupported off Ubuntu CI.
