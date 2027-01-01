# 0051 — In-place ALTER POLICY for safe policy rewrites

**Date/Status:** 2026-12-03 · accepted

**Context:** [Issue #304](https://github.com/osama784/schemamill/issues/304) closes the
`ALTER POLICY` residual that [ADR 0046](./0046-rls-policies-and-enablement-travel-the-model.md):29
named. That ADR deliberately decomposed every `policy-changed` finding into a drop plus a create,
accepting a short within-transaction default-deny window for a table whose row-level security stays
enabled. PostgreSQL 13 and 18 both provide `ALTER POLICY <name> ON <table> [TO roles] [USING (…)]
[WITH CHECK (…)]`, which replaces the named policy's role list and expressions in place; an omitted
clause is left unchanged. The opportunity is to author the safe subset of rewrites in place while
keeping identity, command, permissive, clause-removal, and rename changes on the original
drop+create path, and to state precisely what in-place authorship does and does not prove.

**Decision:**

1. **D1 — Canonical change and step shape.** `policy-changed` stays one `TableChange` carrying both
   halves and gains an optional `inPlace?: true` marker, set only when the name-matched pair keeps
   `command` and `permissive`, keeps every clause present in `before` present in `after`, is not a
   rename, and is **clause-legal**: every modeled clause emitted from `after` is legal for that
   command (`insert` may not carry `using`; `select`/`delete` may not carry `withCheck`; `all` and
   `update` allow both). An illegal pair keeps drop+create rather than emitting SQL PostgreSQL
   rejects. `inPlace` means structural eligibility only, not a promise that render always emits an
   ALTER. Exactly one new step kind, `alter-policy {table, before, after}`, is transactional and
   uses both halves to decide which clauses to write; `policy-added`, `policy-removed`,
   `row-level-security-changed`, and the drop+create decomposition stay byte-identical for every
   non-in-place pair. The marker lives on the diff/plan seam: never on model `Policy`, never in
   compare `--json` (`mapChange` keeps exactly `kind/before/after`), never in workspace
   serialization. The step kind is additive under [ADR 0033](./0033-json-output-envelope.md):23, so
   `schemaVersion` stays `1`.

2. **D2 — AST fields, role specs, and version guards.** A separate `readAlterPolicyDefinition`
   reads `AlterPolicyStmt`'s five fields (`policy_name`, `table`, `roles`, `qual`, `with_check`) and
   cannot reuse `readPolicyDefinition`, which requires `cmd_name`. `ROLESPEC_PUBLIC` collapses to
   the canonical empty role list and `ROLESPEC_CSTRING` yields an opaque quoted-identifier-safe
   role name; `CURRENT_USER`, `SESSION_USER`, `CURRENT_ROLE`, and unknown specs are refused **by
   name** with a whole-statement skip, never quoted into a literal role and never invented. The
   reason for refusal is recorded: a new role-spec family in `Policy.roles` would change canonical
   model bytes, workspace serialization, and the "role names stay opaque" boundary, which is a
   scope shift beyond this slice. `command` and `permissive` come from the already-imported
   policy, never from the ALTER statement. **Omitted-clause merge rule:** a missing `roles`, `qual`,
   or `with_check` inherits from the current draft policy for that table and name *after any
   earlier ALTERs in the same import stream*; building a fresh policy from the statement would
   silently turn a named-role, two-clause policy into PUBLIC with no clauses. A missing policy or
   table takes a named skip. The modeled subset is PostgreSQL 13+: the grammar actions are
   field-for-field identical in REL_13 and REL_18, `CURRENT_ROLE` is the sole post-13 spelling and
   is refused, and `RENAME TO` is a separate `RenameStmt` (`OBJECT_POLICY`) with its own named
   describe and skip diagnostic. There is therefore no Target-version guard and no floor on the new
   live scene: unlike ADR 0025 (`In-place foreign-key enforcement flips`):26, whose
   `ALTER CONSTRAINT` form exists only at target ≥ 18 and so needs a Target guard with its drop+add
   fallback below the floor, every modeled `ALTER POLICY` form exists on the PostgreSQL 13 floor
   and the only post-13 spelling (`CURRENT_ROLE`) is refused by name. No clause-drop syntax exists,
   so clause removal is never modeled in place.

3. **D3 — Transactional classification.** Per [ADR 0007](./0007-transaction-boundaries-follow-step-semantics.md),
   `alter-policy` is `true` in the exhaustive `TRANSACTIONAL` record. Only the two concurrent-index
   kinds and non-plain `detach-partition` remain non-transactional. `groupSteps` coalesces an
   in-place alter with adjacent policy/RLS steps so it never straddles a transaction boundary.

4. **D4 — Plan phase and ordering.** `orderPolicyPhases` emits `alter-policy` in the drops slot, in
   name order, of the same early phase 5a or late phase 11a the old drop occupied: negative RLS
   bits, then drops and in-place alters in name order, then creates, then positive bits. Both halves
   stay on the step so the existing conservative expression analysis and `PolicyPhaseRefusal`
   bytes are unchanged; a roles-only alter may still be refused by that test, and that is accepted.
   RLS enable/force steps are never moved or wrapped around the alter. The `row-level-security`
   live scene's changed policy collapses from six steps to five:
   `alter-row-level-security,drop-policy,alter-policy,create-policy,alter-row-level-security` for
   `keep_policy` (only `using` changes), while `drop_policy`'s drop and `add_policy`'s create stay.
   No invariance claim survives.

5. **D5 — Clause emission and refusal semantics.** `ALTER POLICY` replaces the role list, USING and
   WITH CHECK independently when specified. Emission therefore writes **all modeled clauses from
   `after`** in PostgreSQL grammar order — `TO <roles>`, `USING (<expr>)`, `WITH CHECK (<expr>)` —
   with `TO PUBLIC` written as a bare keyword when `after.roles` is empty (distinct from
   `renderCreatePolicy`, which omits PUBLIC and keeps its exact bytes), named roles via
   `quoteIdentifier`, and no clause lost because D1 excludes removals. Rename stays removal plus
   addition; command/permissive changes and removals keep drop+create; unknown role specs,
   uncuttable expressions, and missing policies or tables skip the whole statement with a named
   diagnostic; `USING (NULL)` is expression text, not clause removal; the two existing policy phase
   refusals and all nine hazard kinds keep their bytes and meanings. D1's clause-legality condition
   excludes the pairs PostgreSQL would reject at apply time. An in-place alter takes the same
   `AccessExclusiveLock` as drop/create: the claim is **no default-deny window**, not "no outage".

6. **D6 — Live-PG evidence.** One new named scene `alter-policy-in-place` runs on PostgreSQL 13 and
   18 with no PG18 floor. Its primary discriminator is SQL-based: the `ScenePlanCheck.failure`
    callback calls `renderSql` on the planned steps and asserts `ALTER POLICY` for the named policy
   and the absence of `DROP POLICY`/`CREATE POLICY` for it. Supporting evidence captures
   `pg_policy.oid` before and after in the same database, unchanged while `polname` is unchanged and
   `polroles`, `pg_get_expr(polqual, polrelid)` and `pg_get_expr(polwithcheck, polrelid)` match the
   target, ruling out a no-op. `AlterPolicy()` updates the existing tuple with the same OID, while
   `CreatePolicy()` allocates a new one. The existing `row-level-security` scene keeps its catalog
   checks and is re-pinned only for D4's five-step sequence. CI-only pass/skip figures come from
   linked CI logs, never a locally skipped live run.

**Supersedes:** [ADR 0046](./0046-rls-policies-and-enablement-travel-the-model.md):13's
"`AlterPolicyStmt` keeps its existing named skip", :17's "A changed policy always decomposes to a
drop plus a create — no `ALTER POLICY` authoring", and :29's "`ALTER POLICY` authoring" deferral,
for the in-place-eligible subset only; and [the RLS policies plan](../plans/rls-policies.md):25,
:45, :47, :54, :55, and :72's deferral/cost/skip wording for that same subset. ADR 0046 is
accepted and immutable: its text and historical counts are not edited, and the rest of its decisions
stand. The plan's bytes are not edited either.

**Consequences:** The common roles/USING/WITH CHECK rewrite no longer exposes a default-deny window
in the middle of a transaction; identity, command, permissive, clause-removal, and rename changes
keep the accepted ADR 0046 window. The diff and plan seam gains a marker and a step kind without a
new model field, a workspace byte change, a compare-JSON key, or a `schemaVersion` bump; older
readers keep reading the same change and step payloads.

Named residuals, all owned by later slices or accepted as limits:

- **Unmodeled-clause drift.** In-place emission rewrites every *modeled* clause from `after`, so
  server-side drift in those clauses is overwritten; a clause outside the modeled subset is left
  untouched because an omitted clause is unchanged. There is no live preflight. Drop+create used to
  wipe all clauses.
- **PG clause-legality at apply time.** D1 excludes pairs whose modeled clauses are illegal for the
  command, but a server-side clause whose legality drifted outside the model can still make
  `AlterPolicy()` fail when the migration is applied.
- **Unchanged lock.** An in-place alter takes the same `AccessExclusiveLock` as drop/create; there
  is no default-deny window, but this is not a claim of no outage.
- **OID-proof limits.** OID reuse after drop/create is possible in principle, and
  `RenamePolicy` also preserves the OID, so the OID check alone is not a proof of in-place
  alteration; the named SQL-absence assertion is the primary discriminator.
- **Role-spec refusal.** `CURRENT_USER`, `SESSION_USER`, `CURRENT_ROLE`, and unknown specs are
  named skips, not modeled roles; a canonical keyword-spec family would need a new ADR.
- **Compare-JSON byte stability.** `inPlace` never reaches compare `--json`; `mapChange` and its
  key-list test stay byte-identical and `schemaVersion` stays `1`.
- **Rollback.** Reverting the code restores drop+create with a new OID and the original window; a
  code revert does not undo SQL already applied, and a reverse migration across versions behaves
  the same way.
