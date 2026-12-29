import { diff } from './diff.ts';
import type {
  Change,
  ColumnFieldChange,
  ExtensionFieldChange,
  IdentityFieldChange,
  RoutineFieldChange,
  SequenceFieldChange,
} from './diff.ts';
import type { SourcePosition } from './diagnostic.ts';
import type { Identity } from './identity.ts';
import {
  canonicalGrants,
  canonicalRoutinePrivileges,
  compareDefaultPrivileges,
  compareGrants,
  compareRoutinePrivileges,
} from './privileges.ts';
import {
  canonicalPolicies,
  canonicalRowLevelSecurity,
  compareProgrammableObjects,
} from './workspace.ts';
import type {
  CheckConstraint,
  Column,
  ColumnAttributes,
  DefaultPrivilege,
  ExclusionConstraint,
  Extension,
  ExtensionIdentity,
  ForeignKey,
  Grant,
  Index,
  IndexOwner,
  Model,
  Policy,
  PrimaryKey,
  ProgrammableObjectIdentity,
  Routine,
  RoutineArgument,
  RoutinePrivilege,
  RoutineReference,
  Rule,
  Sequence,
  SequenceIdentity,
  SequenceOwner,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UniqueConstraint,
  UnsupportedFormTarget,
  View,
  ViewDependency,
  ViewIdentity,
  ViewOutputColumn,
} from './model.ts';
import { viewColumnIncompatibility } from './view-columns.ts';

/**
 * The migration plan: what to change, in the order that works.
 *
 * `plan` runs the diff between a baseline model and a target model, expands every change into
 * executable steps, and reorders them so the dependencies the model can express are respected:
 * sequences before the tables that own them, referencing tables before the tables they
 * reference, constraints before the primary keys and columns they depend on, view drops before
 * the table drops they could block, and view creates after the table work they may read. It is
 * the change engine's ordering pass: the plan carries every payload a renderer needs and
 * partitions its steps into transaction groups, telling a renderer what applies as one unit;
 * hazards are a separate analysis.
 *
 * A step is one of fifty-five kinds. A schema the target's objects use but the baseline's do
 * not becomes a create-schema step. A table addition becomes a create-table step carrying
 * the table's columns and primary key as they are, plus one add-foreign-key step per foreign
 * key, one add-unique-constraint step per unique constraint, one add-check-constraint step per
 * check constraint, one add-exclusion-constraint step per exclusion constraint, and one
 * create-index step per index — the create-table payload is always free of foreign keys, unique
 * constraints, check constraints, exclusion constraints, and indexes, so each attaches
 * with its own step and constraints attach only once every referenced table exists. A table
 * removal becomes a drop-table step. A changed table is mapped member by member: a removed
 * column becomes drop-column, an added column add-column, a changed column alter-column
 * carrying only its differing fields in the fixed order `type`, `notNull`, `notNullName`,
 * `default`, `collation`, `storage`, `compression`, and, when any of `type`, `collation`,
 * `storage`, or `compression` differs, the target-side `attributes` carrier the renderer
 * restates from — except that a `notNullName` difference is name-involved: the plan consumes
 * the `notNull` and `notNullName` fields into a drop-not-null and/or add-not-null step (a drop
 * when the baseline column is NOT NULL, an add when the target is) and keeps only the
 * remaining fields in an alter-column; a changed persistence becomes an alter-persistence
 * step carrying the target state; plus, when the column's identity differs, identity steps:
 * an identity addition becomes an add-identity step carrying the target descriptor, a
 * removal a drop-identity, a change an alter-identity carrying only its differing fields, and
 * a stated sequence-name mismatch a drop-identity and an add-identity (a recreation); a
 * removed, added, or changed primary key becomes a drop-primary-key and/or add-primary-key
 * step; a removed, added, or changed foreign key becomes a drop-foreign-key and/or
 * add-foreign-key step; a removed, added, or changed unique constraint becomes a
 * drop-unique-constraint and/or add-unique-constraint step; a removed, added, or changed check
 * constraint becomes a drop-check-constraint and/or add-check-constraint step; a removed, added,
 * or changed exclusion constraint becomes a drop-exclusion-constraint and/or
 * add-exclusion-constraint step; and a removed, added, or changed index becomes a drop-index
 * and/or create-index step. A changed primary key, foreign key, unique constraint, check
 * constraint, exclusion constraint, or index decomposes into its drop half and its add half.
 * A role-owner change becomes an `alter-owner` step carrying the object identity and the target
 * role. A privilege change becomes one `revoke` step per grant only in the baseline, in table
 * phase 3b, and one `grant` step per grant only in the target, in table phase 18b; a grant
 * present on both sides is never re-sent, `ALL` is never compared against an explicit list, and
 * removing an object suppresses its revokes because a removed object emits no table change.
 * A changed sequence's role owner and grants take the same steps with a sequence identity.
 *
 * The concurrent index kinds and the non-plain detach modes are the plan's non-transactional
 * steps. A create step is `create-index-concurrently` exactly when the target index states
 * `concurrently: true`; a drop step is `drop-index-concurrently` exactly when the baseline index
 * does. The flag never reaches the diff's equality, so a flag-only difference produces no step at
 * all. A `detach-partition` with `mode: 'concurrently'` or `'finalize'` stands alone outside a
 * transaction; the plain mode joins the surrounding transaction group.
 *
 * Identity is never inlined into create-table or add-column: an added table or column whose
 * column carries an identity contributes its own add-identity step, and a column-changed entry
 * with an empty `fields` list (an identity-only change) contributes no alter-column step. No
 * step carries an empty change list.
 *
 * A sequence addition becomes a create-sequence step carrying the sequence's effective options
 * but never its ownership, plus, when the target owns the sequence, an attach step in the
 * ownership phase. A removed sequence becomes a drop-sequence step unless the plan also
 * removes the table or column that owned it: PostgreSQL drops an owned sequence together with
 * its owner, so an explicit drop is suppressed — but only then. A changed sequence maps field
 * by field: an ownership change becomes an ownership alter-sequence step in one of the two
 * ownership phases, a role-owner or privilege change becomes an alter-owner/grant/revoke step on
 * the sequence, and every other changed field becomes an option alter-sequence step, carrying
 * only the fields that differ.
 *
 * A view addition becomes a create-view step carrying the view as stored; a view removal
 * becomes a drop-view step carrying the baseline identity and whether it was materialized. A
 * changed plain view becomes a replace-view step carrying the target view: `CREATE OR REPLACE
 * VIEW` keeps grants, ownership, and dependent views, but PostgreSQL requires compatible output
 * columns. A changed materialized view, or any change between plain and materialized, becomes a
 * drop-view and a create-view; a materialized view cannot be replaced, and the recreate states
 * `WITH NO DATA`. View steps carry no column or table payloads. A materialized view's indexes
 * travel as separate create steps: an added view contributes one per target index, and a
 * recreated one contributes drops for its baseline indexes and creates for all target indexes;
 * the per-index changes the diff reports for that recreated identity are suppressed so the
 * recreate owns them. A removed view emits no index drops — PostgreSQL drops them with it.
 *
 * An extension addition becomes a create-extension step carrying the extension as stored,
 * comment included; its comment still travels through the terminal comment phase as the single
 * rendered source. A removal becomes a drop-extension step carrying the baseline identity. A
 * changed extension maps field by field — today its install schema alone — into an
 * alter-extension step carrying the identity and only the differing value-carrying fields, so
 * the destination is `field.after` and the plan needs no baseline lookup.
 *
 * A routine addition becomes a create-routine step in global phase 1c, before every table phase
 * (a routine may be a column default or a trigger body); a removal becomes a drop-routine step in
 * phase 12a, after every table and view step, immediately before the comments. A changed routine
 * becomes one create-routine step with `replace: true` when PostgreSQL's `CREATE OR REPLACE` can
 * carry the change; a changed routine kind, return type, or parameter shape throws
 * `RoutineReplaceError` instead, because the server requires an explicit drop and create.
 * Triggers never replace in place: a changed trigger is a drop-trigger in phase 4a and a
 * create-trigger in phase 8b, and the plan refuses when a non-transactional step would separate
 * the pair. A changed rule is a create-rule with `replace: true`. Both families are ordered by a
 * stable topological pass: a trigger create follows the routine creates it calls, and a trigger
 * drop precedes the routine drops it called. Routine revokes join table phase 3b, grants and
 * role-owner alters phase 18b, and comments stay in phase 12.
 *
 * A comment addition, change, or removal becomes a comment step carrying a `CommentTarget` and
 * the target's text, absent text meaning `COMMENT … IS NULL`. The target's copied nodes never
 * carry their own `comment`: the step's `text` is the single source of the rendered value. A
 * node a structural change recreates (an index, a primary key, a constraint, a view, or an
 * identity) or a view drop+create (every commented target output column) gets a comment step
 * right after its create when the target node states a comment, because the drop took the old
 * one away; a `replace-view` keeps its output-column comments and re-asserts none. The plan
 * then keeps one step per target, first occurrence wins.
 *
 * Cluster-wide default privileges map to one `alter-default-privileges` step per grant, in scope
 * order: a baseline-only grant scope is revoked, a target-only scope is emitted as declared, and
 * a scope on both sides revokes grants the target drops and grants the additions. Dropping or
 * narrowing a baseline REVOKE scope is a no-op: PostgreSQL's default is no grant, so there is no
 * server-default knowledge to restore. This matters for pg_dump input, which emits a REVOKE
 * before its GRANT for the same scope. Roles are opaque names the plan
 * does not validate; a missing role fails at apply with PostgreSQL's error, consistent with the
 * plan's other in-model assumptions.
 *
 * The final sequence is the concatenation of thirteen global phases plus lettered inserts, in
 * this exact order:
 *
 * 1. create-schema, then create-extension — every schema the target uses that no baseline
 *    object uses, in name order, then every added extension, in name order, before everything
 *    else: an object lives in a schema and may use an extension's type or function, so both
 *    must exist first. The schema step renders `CREATE SCHEMA IF NOT EXISTS`: schemas are not
 *    modeled, so an existing but unmodeled namespace is not a difference and must not fail the
 *    migration;
 * 2. drop-identity — every removed identity whose column survives, in the diff's column and
 *    table order. It runs before every table step: it must precede the `DROP NOT NULL` /
 *    `SET DEFAULT` the table phases put on the same column, and it frees the default sequence
 *    name for the replacement sequence the identity→serial conversion creates in phase 3 (or
 *    for the replacement identity's sequence added in phase 11);
 * 3. create-sequence — one per added sequence, in sequence identity order;
 * 4. ownership detaches — an ownership alter-sequence step for every kept sequence whose
 *    baseline owner table or column the plan removes and whose ownership the target changes.
 *    The detach (`OWNED BY NONE`) must run before the owner's drop, or the drop would cascade
 *    the sequence away;
 * 5. view-owned index drops, then drop-view — every dropped index of a kept or recreated
 *    materialized view, in view identity order, ahead of every removed view and the drop half of
 *    every rewritten one, also in view identity order. An index goes before the view that owns
 *    it; a removed view contributes no index steps because its drop takes its indexes with it.
 *    View drops precede the table phases so a removed view cannot block a table or column drop;
 *    a dependency between views is not modeled, so a dependent view may still fail the drop at
 *    apply. Extension removal carries the same class: `DROP EXTENSION` defaults to RESTRICT,
 *    so a kept object that depends on a removed extension fails at apply (phase 13);
 * 5a. the early policy phase — row-level-security bits and policies for tables in the baseline,
 *    in D6 order: negative bits, policy drops and in-place alters, policy creates, positive bits.
 *    It runs before every table phase so a policy can no longer block a `DROP COLUMN` or `DROP
 *    TABLE` its expression references. A decomposed policy's drop and create stay in this one
 *    phase, and an in-place alter takes the old drop slot in name order;
 * 6. table operations — the eighteen table phases listed below, in their exact order;
 * 7. create-view, then replace-view, then view-owned index creates — every added view and the
 *    create half of every rewritten one, then the changed plain views, then one create step per
 *    target index of every added or recreated matview and of every kept matview's added or
 *    changed index, each bucket in view identity order. A concurrent matview index keeps its
 *    non-transactional classification and stands alone. Views come after every table phase so a
 *    view can reference a newly created table or column; a kept view whose definition references
 *    a dropped object still fails at apply;
 * 8. ownership attaches/re-owns — an ownership alter-sequence step for every kept sequence
 *    whose target ownership differs from its baseline one and whose baseline owner is not
 *    removed in phase 4: a new owner after a phase-4 detach, a new owner over a surviving
 *    baseline one, or a detach when the target drops ownership but keeps the owner;
 * 8a. alter-default-privileges — one step per changed default-privilege grant, after sequence
 *    ownership attaches and before sequence option alters: baseline-only grant scopes are
 *    revoked, target-only scopes are emitted as declared, and shared scopes revoke dropped grants
 *    before granting additions, so a re-tested grant cannot be erased by the revoke preceding it;
 * 9. sequence option alters — one alter-sequence step per changed sequence, carrying its
 *    non-ownership field changes in the diff's fixed order, so each step can be applied in one
 *    statement without passing through an invalid intermediate state;
 * 10. drop-sequence — every removed sequence whose owner the plan does not remove, in sequence
 *    identity order. Drops come after the table phases, so a column `DROP DEFAULT` has already
 *    released the sequence by the time its drop runs; a surviving default that still
 *    references a dropped sequence is a broken target and fails at apply;
 * 11. add-identity, then alter-identity — the identity additions and option alters, in the
 *    diff's column and table order, adds before alters. They run last because `ADD GENERATED`
 *    manufactures a fresh sequence: by then the table phases have produced the column, its
 *    `SET NOT NULL`, and its `DROP DEFAULT`, and phases 2 and 10 have freed the sequence names
 *    the added identities replace. This placement alone makes both conversions compositions of
 *    ordinary steps: serial→identity is a phase-6 `DROP DEFAULT`, a phase-10 sequence drop, and
 *    a phase-11 add-identity; identity→serial is a phase-2 drop-identity, a phase-3
 *    create-sequence, and a phase-6 `SET DEFAULT`;
 * 11a. the late policy phase — policies for tables added by the plan and steps whose opaque
 *    expressions name an identity the plan adds, with their matching drops or in-place alters in
 *    the same phase, in D6 order. It runs after phase 11 so the referenced objects exist; a
 *    policy that also
 *    names a removed or changed identity has no safe phase and is recorded as a `policyRefusal`
 *    for the renderer to refuse. Neither policy phase holds a non-transactional step, so a
 *    concurrent index elsewhere cannot split a drop from its create;
 * 12. comment — every comment addition, change, and removal, in target identity order, before
 *    the extension teardown. Every commented object exists by then (tables, columns,
 *    constraints, and indexes from phase 6, views and their output columns from phase 7,
 *    sequences from phases 3 and 9, identities and their sequences from phase 11, extensions
 *    from phase 1) and comments never affect structure. A removed extension emits no comment
 *    step: the drop takes its comment with it;
 * 13. alter-extension, then drop-extension — the schema moves in name order, then the removals
 *    in name order, last (after every dependent object and comment; a dropped extension takes
 *    its comment with it).
 *
 * A `drop-identity` needs no drop-suppression: an identity reaches the plan as its own removal
 * only when its column survives — a removed column or table carries its identity away in that
 * drop — so every collected drop-identity names an owner that still exists.
 *
 * The table phases inside phase 6 keep their documented semantics; the lettered phases 3a and
 * 16a hold the exclusion constraints, 3b the revokes, and 18b the grants and role owners:
 *
 * 1. drop-foreign-key — the diff-derived drops, then the steps synthesized for primary-key
 *    changes and the cycle-breaking drops described below;
 * 2. drop-index — the diff-derived drops, before the table and column drops that would take
 *    their columns away;
 * 3. drop-check-constraint — likewise, before the table and column drops;
 * 3a. drop-exclusion-constraint — its own distinct phase, immediately after check drops and
 *     before the unique drops;
 * 3b. revoke — one step per grant a kept table or sequence carries in the baseline but not the
 *     target, immediately after the exclusion drops and before phase 4. Removed objects emit no
 *     revoke: the object's drop takes its privileges with it;
 * 4. drop-unique-constraint — likewise, before the table and column drops;
 * 5. drop-table — dependency-ordered among themselves, see below. Removed tables go before the
 *    primary-key and column drops, so a constraint a removed table still holds on a kept
 *    table's primary key or column is gone with that table before the primary key or column is
 *    dropped;
 * 6. drop-primary-key — after the tables that may reference it are gone and the foreign keys
 *    that survive it are set aside, and before the columns it covers are dropped;
 * 7. drop-column;
 * 8. create-table;
 * 9. add-column;
 * 10. drop-not-null — the name-involved not-null drops, before the column alterations they
 *     bracket. Each carries the name the baseline column's not-null constraint had, or no
 *     name when it was unnamed;
 * 11. alter-column — after the not-null drops and before the not-null adds, so a
 *     name-involved change never rides an alter-column;
 * 12. add-not-null — the name-involved not-null adds, after the column alterations. Each
 *     carries the target constraint's name, or no name when the target's not-null fact is
 *     unnamed;
 * 13. alter-storage-parameters, then alter-persistence — storage parameters first, sorted SET
 *     before sorted RESET, then the target-side persistence changes; each persistence step
 *     carries the target's persistence, or nothing for `SET LOGGED`;
 * 14. add-primary-key — after its columns exist;
 * 15. add-unique-constraint — after its columns exist;
 * 16. add-check-constraint — after its columns exist;
 * 16a. add-exclusion-constraint — its own distinct phase, immediately after check adds and
 *     before index creates;
 * 17. create-index — after its columns exist; the concurrent variant stands alone;
 * 18. add-foreign-key — last, once both the table and the referenced table exist, with the
 *     synthesized primary-key dependents after the diff-derived adds;
 * 18b. grant, then alter-owner — one grant per grant only in the target and one role-owner alter
 *     per changed table or sequence, after every add-foreign-key so the object and its grants
 *     exist before the privileges are asserted.
 *
 * Partition work brackets the table work: `detach-partition` steps run just before the drops,
 * `alter-partitioning` just after the phase-13 persistence alters, and `attach-partition` after
 * the partitioning alters and before the primary-key adds. A target-created table carries its
 * `PARTITION BY` in the create-table payload, so it needs no separate partitioning alter. One
 * `refuse-unsupported-form` step is emitted per refused source form — including forms on
 * otherwise unchanged tables — in the terminal refusal phase after the comments.
 *
 * Within a phase, steps keep the relative order the diff produced: table and sequence changes
 * in identity order, and inside a changed table the diff's documented member order. A table
 * addition contributes its unique-constraint, check-constraint, exclusion-constraint, and index
 * steps to the add phases and its foreign-key steps to the last table phase, each in the added
 * table's canonical order.
 * The steps synthesized for primary-key changes are ordered as described below, and the
 * cycle-breaking drop-foreign-key steps close table phase 1.
 *
 * A surviving foreign key can depend on a primary key that changes. Dropping a key while a
 * live foreign key still references it fails, whatever engine runs the plan, so the ordering
 * pass synthesizes the missing halves. For every primary-key drop on a kept table T, each
 * baseline foreign key on a table that survives whose resolved referenced columns are exactly
 * T's dropped primary-key columns — an empty `referencedColumns` resolves to T's baseline
 * primary key — and whose payload the target still carries unchanged (same owning table, same
 * identity, equal fields) gets a drop-foreign-key step with the baseline payload in table
 * phase 1 and an add-foreign-key step with the target payload in table phase 18. The diff's own
 * drops and adds are never duplicated: only the occurrences the diff's identical-pair
 * cancellation leaves in place are synthesized, so a foreign key the diff removes or replaces
 * needs nothing here, and a removed table's constraints are already gone when table phase 5
 * finishes. The synthesized drops follow the diff-derived drops and precede the cycle-breaking
 * drops; the synthesized adds follow the diff-derived adds. Primary-key drops are walked in
 * diff order, and for each drop its dependents come in owning-table identity order, then in
 * canonical foreign-key order.
 *
 * Table phase 5 is dependency-ordered. When a removed table references another removed table, the
 * referencing table must be dropped first, or the referenced table's constraint would still
 * be in the way. The order is a deterministic Kahn's algorithm:
 *
 * - A remaining removed table is ready when no other remaining removed table references it.
 *   Among ready tables, the one with the smallest identity wins: schema, then name, plain
 *   JavaScript string comparison, which is the order the diff reports identities in. A
 *   foreign key a table holds to itself never blocks it; dropping the table drops the key too.
 * - When no table is ready and tables remain, the remainder holds at least one reference
 *   cycle. The smallest-identity remaining table T is scheduled next, but first one
 *   drop-foreign-key step is emitted for every foreign key on another remaining removed table
 *   that references T. Those steps are ordered by the referencing table's identity, and within
 *   one table by its canonical foreign-key order. A self-reference never needs one: it goes
 *   away with the table. After them T has no incoming reference left from a remaining table,
 *   so its drop is legal, and the algorithm continues with the tables that remain.
 *
 * The algorithm never depends on the order either model's table or foreign-key arrays arrive
 * in: the diff is order-insensitive, and the ordering rules above are total. Structurally
 * equal models in any insertion order therefore produce deep-equal plans.
 *
 * The plan assumes well-formed models: foreign keys point at tables the model contains, key
 * columns exist, and a table's columns are unique by name. It resolves every target sequence's
 * `ownedBy` against the target model and throws `SequenceOwnershipError` when the owner table or
 * column is absent, before any step is built; it validates nothing else. Import and introspection
 * are where the rest of well-formedness comes from. Baseline owners are carried as `before`
 * values only and are not validated. Every step carries an independent copy of the payloads it
 * embeds, so mutating a plan never affects the caller's models, and `plan` never mutates its
 * inputs.
 */

/**
 * A migration plan: the ordered steps that move a baseline model to its target, partitioned
 * into transaction groups.
 */
export interface Plan {
  /** Every step, in execution order. */
  readonly steps: readonly Step[];

  /**
   * The transaction partition of `steps`: non-empty half-open ranges that tile
   * `[0, steps.length)` in order, with `transactional: false` marking a standalone group that
   * applies outside a transaction. Empty when the plan has no steps.
   */
  readonly groups: readonly TransactionGroup[];

  /**
   * The first policy with no safe insertion phase, when one exists. Its opaque expression
   * conservatively names an identity the plan adds and an identity the plan removes or changes:
   * the early phase would run before the added object exists, the late phase would run before
   * the removed or changed object is gone, and splitting the drop from its create would leave
   * a default-deny window. The renderer refuses such a plan before emitting any SQL.
   */
  readonly policyRefusal?: PolicyPhaseRefusal;
}

/** The identities that make one policy's expression unplaceable in either policy phase. */
export interface PolicyPhaseRefusal {
  readonly table: TableIdentity;
  /** The policy's name, as written. */
  readonly policy: string;
  /** The first identity the plan adds that the expression conservatively mentions. */
  readonly addedIdentity: string;
  /** The first identity the plan removes or changes that the expression mentions. */
  readonly removedIdentity: string;
}

/** A run of consecutive plan steps that applies as one unit: `[start, end)` indices into `Plan.steps`. */
export interface TransactionGroup {
  readonly start: number;
  readonly end: number;
  /** `false` means the group applies outside a transaction (no wrapper). */
  readonly transactional: boolean;
}

/**
 * The entity a `comment` step (or a `comment-changed` change) names: one variant per
 * `COMMENT ON` object form the model carries. Each carries the node or identity the renderer
 * needs, never the comment text itself — the step's `text` is the single source of the rendered
 * value, and a copied target's nodes carry no `comment` of their own. The constraint and index
 * variants carry the whole node because an unnamed node's server name is synthesized at render
 * time, and `view` carries `materialized` because the rendered keyword differs and a
 * `ViewIdentity` alone does not say which kind it names. The not-null variant carries the whole
 * column because the renderer resolves the constraint name at render time from `notNullName` or
 * the synthesized formula, exactly as it does for the other constraint variants.
 *
 * The `identity-sequence` and `view-column` variants are identity-only: they name an identity
 * column's implicit sequence (carrying the modeled sequence name only when the source states
 * one — the renderer refuses an unnamed identity sequence rather than synthesizing PostgreSQL's
 * default name) and a view's output column (the owning view identity plus the column name,
 * the same form for plain and materialized views). Neither carries a whole node, so neither
 * adds name claims or enters the index-name collision guard.
 */
export type CommentTarget =
  | { readonly kind: 'table'; readonly table: TableIdentity }
  | { readonly kind: 'column'; readonly table: TableIdentity; readonly column: string }
  | {
      readonly kind: 'identity-sequence';
      readonly table: TableIdentity;
      readonly column: string;
      readonly sequenceName?: SequenceIdentity;
    }
  | {
      readonly kind: 'not-null';
      readonly table: TableIdentity;
      readonly column: Column;
    }
  | { readonly kind: 'sequence'; readonly sequence: SequenceIdentity }
  | { readonly kind: 'view'; readonly view: ViewIdentity; readonly materialized: boolean }
  | { readonly kind: 'view-column'; readonly view: ViewIdentity; readonly column: string }
  | { readonly kind: 'extension'; readonly extension: ExtensionIdentity }
  | { readonly kind: 'index'; readonly table: TableIdentity; readonly index: Index }
  | { readonly kind: 'primary-key'; readonly table: TableIdentity; readonly primaryKey: PrimaryKey }
  | {
      readonly kind: 'unique-constraint';
      readonly table: TableIdentity;
      readonly uniqueConstraint: UniqueConstraint;
    }
  | {
      readonly kind: 'check-constraint';
      readonly table: TableIdentity;
      readonly checkConstraint: CheckConstraint;
    }
  | {
      readonly kind: 'exclusion-constraint';
      readonly table: TableIdentity;
      readonly exclusionConstraint: ExclusionConstraint;
    }
  | {
      readonly kind: 'foreign-key';
      readonly table: TableIdentity;
      readonly foreignKey: ForeignKey;
    }
  | { readonly kind: 'routine'; readonly routine: RoutineReference }
  | { readonly kind: 'trigger'; readonly trigger: ProgrammableObjectIdentity }
  | { readonly kind: 'rule'; readonly rule: ProgrammableObjectIdentity };

/**
 * The object a privilege step addresses: a table, a sequence, or a routine. All three carry
 * opaque role names and none is a grantor — non-owner grantors stay named import skips.
 */
export type ObjectPrivilegeTarget =
  | { readonly kind: 'table'; readonly table: TableIdentity }
  | { readonly kind: 'sequence'; readonly sequence: SequenceIdentity }
  | { readonly kind: 'routine'; readonly routine: RoutineReference };

/** One planned action. */
export type Step =
  /**
   * The target uses a non-`public` schema that no baseline object uses; schemas are not modeled,
   * so this is the only step that creates a namespace. Idempotent at apply.
   */
  | { kind: 'create-schema'; schema: string }
  /** The target has a table the baseline does not; a copy without its foreign keys. */
  | { kind: 'create-table'; table: Table }
  /** The baseline has a table the target does not. */
  | { kind: 'drop-table'; table: TableIdentity }
  /** The target has a column the baseline does not. */
  | { kind: 'add-column'; table: TableIdentity; column: Column }
  /** The baseline has a column the target does not. */
  | { kind: 'drop-column'; table: TableIdentity; column: Column }
  /**
   * A column both sides have with differing fields, in the fixed order `type`, `notNull`,
   * `notNullName`, `default`, `collation`, `storage`, `compression`. A `generated` difference is
   * never carried here: it decomposes into a `drop-column` and an `add-column` instead. A
   * name-involved change
   * (a differing `notNullName`) consumes both not-null fields into
   * `drop-not-null`/`add-not-null` steps and leaves only the other fields here. The
   * `attributes` carrier is the target side, present exactly when the diff reports one of
   * `type`, `collation`, `storage`, or `compression`.
   */
  | {
      kind: 'alter-column';
      table: TableIdentity;
      name: string;
      fields: readonly ColumnFieldChange[];
      attributes?: ColumnAttributes;
    }
  /**
   * The baseline has a not-null fact on a column the target does not keep: a named
   * `drop-not-null` drops the constraint by name, an unnamed one drops the column's not-null.
   */
  | { kind: 'drop-not-null'; table: TableIdentity; column: string; name?: string }
  /**
   * The target has a not-null fact on a column the baseline does not: a named `add-not-null`
   * adds the named constraint, an unnamed one sets the column's not-null.
   */
  | { kind: 'add-not-null'; table: TableIdentity; column: string; name?: string }
  /**
   * A table's storage parameters: `set` names the keys whose target value is stated and differs
   * from the baseline, `reset` the keys the target no longer states. Both lists are sorted, and a
   * key never appears in both — `SET` replaces a value, so a changed key needs no reset.
   */
  | {
      kind: 'alter-storage-parameters';
      table: TableIdentity;
      /** Target keys and textual values to `SET`, in sorted key order. */
      set: Readonly<Record<string, string>>;
      /** Target-omitted keys to `RESET`, in sorted order. */
      reset: readonly string[];
    }
  /**
   * The target's table persistence: `unlogged` sets `SET UNLOGGED`, and an absent persistence
   * states the `LOGGED` default (`SET LOGGED`).
   */
  | { kind: 'alter-persistence'; table: TableIdentity; persistence?: TablePersistence }
  /**
   * A table becomes a partition of `parent`: `ALTER TABLE parent ATTACH PARTITION table …`.
   * `bound` is the target's bound as stored.
   */
  | {
      kind: 'attach-partition';
      table: TableIdentity;
      parent: TableIdentity;
      bound: NonNullable<Table['partitionOf']>['bound'];
    }
  /**
   * A table stops being a partition of `parent`. `plain` is transactional; `concurrently` and
   * `finalize` stand alone outside any transaction (ADR 0007).
   */
  | {
      kind: 'detach-partition';
      table: TableIdentity;
      parent: TableIdentity;
      mode: 'plain' | 'concurrently' | 'finalize';
    }
  /**
   * The target's partitioning descriptor. An absent `partition` states that the table is no
   * longer partitioned; the renderer refuses that form rather than inventing SQL for it.
   */
  | {
      kind: 'alter-partitioning';
      table: TableIdentity;
      partition?: NonNullable<Table['partition']>;
    }
  /**
   * A source form the importer refused by name. The marker rides on the step itself, verbatim,
   * so neither diffing nor rendering can silently drop it. `identity` names the table, routine,
   * trigger, or rule the form was refused on; the table variant keeps its original spelling.
   * `form` is the family's own form name: the table markers use `like`, `inherits`, or
   * `alter-partition-by`, and a programmable object carries its refused DDL form as written.
   */
  | {
      kind: 'refuse-unsupported-form';
      identity: UnsupportedFormTarget;
      form: string;
      detail: string;
      position: SourcePosition;
    }
  /** The target has an identity on a column the baseline does not; the full effective descriptor. */
  | { kind: 'add-identity'; table: TableIdentity; name: string; identity: Identity }
  /** The baseline has an identity on a column the target does not. */
  | { kind: 'drop-identity'; table: TableIdentity; name: string }
  /** An identity both sides have with differing options, in the diff's fixed field order. */
  | {
      kind: 'alter-identity';
      table: TableIdentity;
      name: string;
      fields: readonly IdentityFieldChange[];
    }
  /** The target has a primary key the baseline does not. */
  | { kind: 'add-primary-key'; table: TableIdentity; primaryKey: PrimaryKey }
  /** The baseline has a primary key the target does not. */
  | { kind: 'drop-primary-key'; table: TableIdentity; primaryKey: PrimaryKey }
  /** The target has a foreign key the baseline does not. */
  | { kind: 'add-foreign-key'; table: TableIdentity; foreignKey: ForeignKey }
  /** The baseline has a foreign key the target does not. */
  | { kind: 'drop-foreign-key'; table: TableIdentity; foreignKey: ForeignKey }
  /** The target has a unique constraint the baseline does not. */
  | { kind: 'add-unique-constraint'; table: TableIdentity; uniqueConstraint: UniqueConstraint }
  /** The baseline has a unique constraint the target does not. */
  | { kind: 'drop-unique-constraint'; table: TableIdentity; uniqueConstraint: UniqueConstraint }
  /** The target has a check constraint the baseline does not. */
  | { kind: 'add-check-constraint'; table: TableIdentity; checkConstraint: CheckConstraint }
  /** The baseline has a check constraint the target does not. */
  | { kind: 'drop-check-constraint'; table: TableIdentity; checkConstraint: CheckConstraint }
  /** The target has an exclusion constraint the baseline does not. */
  | {
      kind: 'add-exclusion-constraint';
      table: TableIdentity;
      exclusionConstraint: ExclusionConstraint;
    }
  /** The baseline has an exclusion constraint the target does not. */
  | {
      kind: 'drop-exclusion-constraint';
      table: TableIdentity;
      exclusionConstraint: ExclusionConstraint;
    }
  /** The target has a standalone index the baseline does not, on the named owner. */
  | { kind: 'create-index'; owner: IndexOwner; index: Index }
  /** The baseline has a standalone index the target does not, on the named owner. */
  | { kind: 'drop-index'; owner: IndexOwner; index: Index }
  /** Like `create-index`, applied `CONCURRENTLY`, outside a transaction. */
  | { kind: 'create-index-concurrently'; owner: IndexOwner; index: Index }
  /** Like `drop-index`, applied `CONCURRENTLY`, outside a transaction. */
  | { kind: 'drop-index-concurrently'; owner: IndexOwner; index: Index }
  /** The target carries a policy the baseline does not, created with its target payload. */
  | { kind: 'create-policy'; table: TableIdentity; policy: Policy }
  /** The baseline carries a policy the target does not; a rename reads as drop plus create. */
  | { kind: 'drop-policy'; table: TableIdentity; policy: Policy }
  /**
   * A matched policy pair eligible for in-place authoring: identity, command, permissive, and
   * clause presence are preserved, so both halves travel on the step for clause emission. It
   * takes the drop slot in the policy phase, never a create half.
   */
  | { kind: 'alter-policy'; table: TableIdentity; before: Policy; after: Policy }
  /**
   * One differing row-level-security bit. `enabled` renders `ENABLE`/`DISABLE`, `forced`
   * renders `FORCE`/`NO FORCE`; each step carries the target value for that one bit.
   */
  | {
      kind: 'alter-row-level-security';
      table: TableIdentity;
      field: 'enabled' | 'forced';
      value: boolean;
    }
  /** The target has a sequence the baseline does not; a copy without its ownership. */
  | { kind: 'create-sequence'; sequence: Sequence }
  /** The baseline has a sequence the target does not. */
  | { kind: 'drop-sequence'; sequence: SequenceIdentity }
  /** A sequence both sides have with differing fields, in the diff's fixed field order. */
  | {
      kind: 'alter-sequence';
      sequence: SequenceIdentity;
      fields: readonly SequenceFieldChange[];
    }
  /** The target has an extension the baseline does not; the full entity, comment included. */
  | { kind: 'create-extension'; extension: Extension }
  /**
   * An extension both sides have with differing fields, in the diff's fixed field order. The
   * fields are value-carrying, so the destination is `field.after` and no baseline lookup is
   * needed.
   */
  | {
      kind: 'alter-extension';
      extension: ExtensionIdentity;
      fields: readonly ExtensionFieldChange[];
    }
  /** The baseline has an extension the target does not. */
  | { kind: 'drop-extension'; extension: ExtensionIdentity }
  /**
   * The target has a routine the baseline does not, or a changed routine the plan re-creates:
   * `replace` marks `CREATE OR REPLACE` (only for a same-identity change PostgreSQL accepts).
   */
  | { kind: 'create-routine'; routine: Routine; replace?: true }
  /** The baseline has a routine the target does not. */
  | { kind: 'drop-routine'; routine: RoutineReference }
  /** The target has a trigger the baseline does not. */
  | { kind: 'create-trigger'; trigger: Trigger }
  /** The baseline has a trigger the target does not, or the drop half of a changed one. */
  | { kind: 'drop-trigger'; trigger: ProgrammableObjectIdentity }
  /** The target has a rule the baseline does not, or a changed one re-created with `replace`. */
  | { kind: 'create-rule'; rule: Rule; replace?: true }
  /** The baseline has a rule the target does not. */
  | { kind: 'drop-rule'; rule: ProgrammableObjectIdentity }
  /** The target has a view the baseline does not; `materialized` decides the rendered keyword. */
  | { kind: 'create-view'; view: View }
  /**
   * The baseline has a view the target does not, or the drop half of a rewritten one;
   * `materialized` decides the rendered keyword.
   */
  | { kind: 'drop-view'; view: ViewIdentity; materialized: boolean }
  /**
   * A plain view both sides have with a differing definition or check option:
   * `CREATE OR REPLACE VIEW`. Never materialized: a materialized view is dropped and created.
   */
  | { kind: 'replace-view'; view: View }
  /** The target's role owner on a table or sequence, as an opaque role name. */
  | { kind: 'alter-owner'; object: ObjectPrivilegeTarget; owner: string }
  /** One grant only the target carries, on a table or sequence. */
  | { kind: 'grant'; object: ObjectPrivilegeTarget; grant: Grant }
  /** One grant only the baseline carries, on a kept table or sequence. */
  | { kind: 'revoke'; object: ObjectPrivilegeTarget; grant: Grant }
  /** One target default-privilege scope; a revoke scope renders before any grant scope. */
  | { kind: 'alter-default-privileges'; privilege: DefaultPrivilege }
  /**
   * The target's comment on `target`, or the comment's removal when `text` is absent
   * (`COMMENT … IS NULL`). `text` is the single source of the rendered value: the copied
   * target's nodes carry no `comment` of their own.
   */
  | { kind: 'comment'; target: CommentTarget; text?: string };

/**
 * The exhaustiveness guard for a union `switch`: every `switch` that must understand each member
 * ends its `default` clause here, so a member with no case fails to typecheck. It throws with
 * `context` and the offending `kind` or `field` when one is present, else the whole value.
 */
export function assertNever(value: never, context: string): never {
  const { kind, field } = value as { kind?: unknown; field?: unknown };
  const detail =
    typeof kind === 'string' ? kind : typeof field === 'string' ? field : String(value);
  throw new Error(`Unhandled ${context}: ${detail}`);
}

/**
 * Whether each step kind may run inside a transaction. Every kind but the two concurrent index
 * kinds is transactional at the kind level; a `detach-partition` is classified per step by
 * `stepIsTransactional`, because only its `concurrently` and `finalize` modes are standalone.
 * The `Record` is compile-time exhaustive over `Step['kind']`, so a future kind must be classified
 * before the package compiles. A `false` kind makes `groupSteps` stand its step alone, outside any
 * wrapper.
 */
export const TRANSACTIONAL: Record<Step['kind'], boolean> = {
  'create-schema': true,
  'create-table': true,
  'drop-table': true,
  'add-column': true,
  'drop-column': true,
  'alter-column': true,
  'drop-not-null': true,
  'add-not-null': true,
  'alter-storage-parameters': true,
  'alter-persistence': true,
  'attach-partition': true,
  'detach-partition': true,
  'alter-partitioning': true,
  'refuse-unsupported-form': true,
  'add-identity': true,
  'drop-identity': true,
  'alter-identity': true,
  'add-primary-key': true,
  'drop-primary-key': true,
  'add-foreign-key': true,
  'drop-foreign-key': true,
  'add-unique-constraint': true,
  'drop-unique-constraint': true,
  'add-check-constraint': true,
  'drop-check-constraint': true,
  'add-exclusion-constraint': true,
  'drop-exclusion-constraint': true,
  'create-index': true,
  'drop-index': true,
  'create-index-concurrently': false,
  'drop-index-concurrently': false,
  'create-policy': true,
  'drop-policy': true,
  'alter-policy': true,
  'alter-row-level-security': true,
  'create-sequence': true,
  'drop-sequence': true,
  'alter-sequence': true,
  'create-view': true,
  'drop-view': true,
  'replace-view': true,
  'create-extension': true,
  'alter-extension': true,
  'drop-extension': true,
  'create-routine': true,
  'drop-routine': true,
  'create-trigger': true,
  'drop-trigger': true,
  'create-rule': true,
  'drop-rule': true,
  'alter-owner': true,
  grant: true,
  revoke: true,
  'alter-default-privileges': true,
  comment: true,
};

/**
 * Whether one step may run inside a transaction. A `detach-partition` is transactional only in
 * its plain mode: `CONCURRENTLY` and `FINALIZE` are standalone statements (ADR 0007). Every
 * other kind follows `TRANSACTIONAL`.
 */
export function stepIsTransactional(step: Step): boolean {
  if (step.kind === 'detach-partition' && step.mode !== 'plain') return false;
  return TRANSACTIONAL[step.kind];
}

/**
 * Partitions `steps` into transaction groups: consecutive steps `isTransactional` classifies as
 * transactional coalesce into one group; a step it classifies as non-transactional becomes a
 * group of its own, even beside another non-transactional step. Groups are non-empty and tile
 * `[0, steps.length)` in order; an empty step list yields no groups. `plan` uses the step-kind
 * classification above; the predicate parameter is a seam that lets tests exercise the
 * standalone path.
 */
export function groupSteps(
  steps: readonly Step[],
  isTransactional: (step: Step) => boolean = stepIsTransactional,
): readonly TransactionGroup[] {
  const groups: TransactionGroup[] = [];
  let open: { start: number; transactional: boolean } | undefined;
  for (let index = 0; index < steps.length; index += 1) {
    const transactional = isTransactional(steps[index]!);
    if (open !== undefined && open.transactional && transactional) continue;
    if (open !== undefined) {
      groups.push({ start: open.start, end: index, transactional: open.transactional });
    }
    open = { start: index, transactional };
  }
  if (open !== undefined) {
    groups.push({ start: open.start, end: steps.length, transactional: open.transactional });
  }
  return groups;
}

/**
 * Every schema a model's objects name: table, sequence, view, and extension schemas, plus the
 * schemas of stated identity sequence names. `public` is excluded, and the result is deduped and
 * in name order. A schema is not a modeled entity, so this inventory is the only offline view of
 * which namespaces the objects need.
 */
function schemaInventory(model: Model): readonly string[] {
  const schemas = new Set<string>();
  for (const table of model.tables) {
    schemas.add(table.schema);
    for (const column of table.columns) {
      const sequenceName = column.identity?.sequenceName;
      if (sequenceName !== undefined) schemas.add(sequenceName.schema);
    }
  }
  for (const sequence of model.sequences) schemas.add(sequence.schema);
  for (const view of model.views) schemas.add(view.schema);
  for (const extension of model.extensions) schemas.add(extension.schema);
  for (const routine of model.routines ?? []) schemas.add(routine.schema);
  schemas.delete('public');
  return [...schemas].sort(compareStrings);
}

/**
 * One `create-schema` step for every schema the target uses that no baseline object uses, in
 * name order. A baseline-only schema emits nothing: schema drops are out of scope.
 */
function schemaSteps(baseline: Model, target: Model): readonly Step[] {
  const baselineSchemas = new Set(schemaInventory(baseline));
  return schemaInventory(target)
    .filter((schema) => !baselineSchemas.has(schema))
    .map((schema) => ({ kind: 'create-schema', schema }));
}

/**
 * Thrown by `plan` when a target sequence's `ownedBy` names a table or column the target model
 * does not carry. The plan would otherwise emit an ownership attach PostgreSQL cannot execute,
 * so the malformed target is refused before any step is built. Baseline owners are never
 * validated: they only ever become `before` values.
 *
 * `sequence` and `owner` are independent copies of the model's objects; `missing` names which
 * lookup failed, the owner table itself or the owner column once the table resolves.
 */
export class SequenceOwnershipError extends Error {
  /** The target sequence whose `ownedBy` does not resolve, copied. */
  readonly sequence: SequenceIdentity;
  /** The unresolved owner, copied. */
  readonly owner: SequenceOwner;
  /** Which lookup failed: the owner table, or the owner column on the resolved table. */
  readonly missing: 'table' | 'column';

  constructor(sequence: SequenceIdentity, owner: SequenceOwner, missing: 'table' | 'column') {
    const sequenceName = `${sequence.schema}.${sequence.name}`;
    const ownerTable = `${owner.table.schema}.${owner.table.name}`;
    super(
      missing === 'table'
        ? `sequence ${sequenceName} is owned by ${ownerTable}.${owner.column}, but the target model has no table ${ownerTable}`
        : `sequence ${sequenceName} is owned by ${ownerTable}.${owner.column}, but the target model has no column ${owner.column} on table ${ownerTable}`,
    );

    this.name = 'SequenceOwnershipError';
    this.sequence = copySequenceIdentity(sequence);
    this.owner = copyOwner(owner);
    this.missing = missing;
  }
}

/**
 * Thrown by `plan` when a routine cannot be re-created with `CREATE OR REPLACE`: PostgreSQL
 * refuses a changed routine kind, return type, or parameter shape (an `OUT`/`TABLE` change, a
 * renamed input argument, a changed input mode, or a removed input default), so the author must
 * drop and create it explicitly. `fields` names the offending diff fields; no step is returned.
 */
export class RoutineReplaceError extends Error {
  /** The routine, copied from the target model. */
  readonly routine: RoutineReference;
  /** The offending field names, in the diff's fixed order. */
  readonly fields: readonly RoutineFieldChange['field'][];

  constructor(routine: RoutineReference, fields: readonly RoutineFieldChange['field'][]) {
    super(
      `routine ${routine.schema}.${routine.name}(${routine.args.join(', ')}) cannot be replaced in place: ` +
        `${fields.join(', ')} changed; drop and recreate it explicitly`,
    );
    this.name = 'RoutineReplaceError';
    this.routine = copyRoutineReference(routine);
    this.fields = [...fields];
  }
}

/** The reason a programmable dependency graph cannot be executed safely. */
export type ProgrammableDependencyErrorReason =
  'cycle' | 'dangling-table' | 'dangling-routine' | 'split-replacement';

/**
 * Thrown by `plan` when the programmable objects' dependency graph is unsafe: a target trigger
 * or rule names a table the target model does not carry, a target trigger calls a routine the
 * target model does not carry, the scheduled nodes form a cycle, or a changed trigger's drop
 * and create land in different transaction groups (a non-transactional step between the 4a and
 * 8b slots). `identities` names the offenders in canonical order; no step is returned.
 */
export class ProgrammableDependencyError extends Error {
  readonly reason: ProgrammableDependencyErrorReason;
  /** The offending identities as unquoted text, in canonical order. */
  readonly identities: readonly string[];

  private constructor(
    reason: ProgrammableDependencyErrorReason,
    message: string,
    identities: readonly string[],
  ) {
    super(message);
    this.name = 'ProgrammableDependencyError';
    this.reason = reason;
    this.identities = [...identities].sort(compareStrings);
  }

  /** A target trigger or rule targets a table its model does not carry. */
  static danglingTable(owner: string, table: TableIdentity): ProgrammableDependencyError {
    const name = `${table.schema}.${table.name}`;
    return new ProgrammableDependencyError(
      'dangling-table',
      `programmable dependency: ${owner} targets table ${name}, which the target model does not carry`,
      [owner, name],
    );
  }

  /** A target trigger calls a routine its model does not carry. */
  static danglingRoutine(owner: string, routine: TableIdentity): ProgrammableDependencyError {
    const name = `${routine.schema}.${routine.name}`;
    return new ProgrammableDependencyError(
      'dangling-routine',
      `programmable dependency: ${owner} calls routine ${name}(), which the target model does not carry`,
      [owner, name],
    );
  }

  /** The dependency graph's remaining nodes form a cycle. */
  static cycle(nodes: readonly string[]): ProgrammableDependencyError {
    const sorted = [...nodes].sort(compareStrings);
    return new ProgrammableDependencyError(
      'cycle',
      `programmable dependency cycle: ${sorted.join(', ')}`,
      sorted,
    );
  }

  /** A changed trigger's drop and create would run in different transaction groups. */
  static splitReplacement(trigger: ProgrammableObjectIdentity): ProgrammableDependencyError {
    const name = `${trigger.table.schema}.${trigger.table.name}.${trigger.name}`;
    return new ProgrammableDependencyError(
      'split-replacement',
      `trigger ${name} is dropped and re-created across transaction groups; a non-transactional step between the drop and create slots would split the replacement`,
      [name],
    );
  }
}

/** The reason a view dependency graph cannot be executed safely. */
export type ViewDependencyErrorReason = 'blocking-dependent' | 'cycle' | 'unmodeled-view';

/**
 * Thrown by `plan` when a view's recorded dependencies make the plan unsafe to execute. Three
 * cases share the type: a recreated view has a baseline dependent that is not scheduled for drop
 * (`blocking-dependent`); the scheduled views form a dependency cycle (`cycle`); or a scheduled
 * view records a `kind: 'view'` dependency that no view in that side's model resolves
 * (`unmodeled-view`). `relation` dependencies never refuse. The message names every member in
 * identity order; no step is emitted for a refused plan.
 */
export class ViewDependencyError extends Error {
  readonly reason: ViewDependencyErrorReason;
  /** The views named by the message, in identity order, copied from the model. */
  readonly views: readonly ViewIdentity[];
  /** The unmodeled facts, present only for `unmodeled-view`, copied from the model. */
  readonly dependencies: readonly ViewDependency[];

  private constructor(
    reason: ViewDependencyErrorReason,
    views: readonly ViewIdentity[],
    message: string,
    dependencies: readonly ViewDependency[] = [],
  ) {
    super(message);
    this.name = 'ViewDependencyError';
    this.reason = reason;
    this.views = views.map(copyViewIdentity);
    this.dependencies = dependencies.map(copyViewDependency);
  }

  /** An unchanged dependent would hold a `_RETURN` dependency while its base is dropped. */
  static blockingDependent(
    base: ViewIdentity,
    dependents: readonly ViewIdentity[],
  ): ViewDependencyError {
    const sorted = [...dependents].sort(compareViewIdentities);
    return new ViewDependencyError(
      'blocking-dependent',
      [base, ...sorted],
      `view dependency: view ${viewName(base)} cannot be recreated while dependent views ${sorted
        .map(viewName)
        .join(', ')} are not scheduled for drop`,
    );
  }

  /** The scheduled views form a dependency cycle, so no valid order exists. */
  static cycle(members: readonly ViewIdentity[]): ViewDependencyError {
    const sorted = [...members].sort(compareViewIdentities);
    return new ViewDependencyError(
      'cycle',
      sorted,
      `view dependency cycle among views ${sorted.map(viewName).join(', ')}`,
    );
  }

  /** A scheduled view names a view dependency that the same side's model does not carry. */
  static unmodeled(
    pairs: readonly { readonly view: ViewIdentity; readonly dependency: ViewDependency }[],
  ): ViewDependencyError {
    const sorted = [...pairs].sort(
      (left, right) =>
        compareViewIdentities(left.view, right.view) ||
        compareViewIdentities(left.dependency, right.dependency),
    );
    return new ViewDependencyError(
      'unmodeled-view',
      sorted.map((pair) => pair.view),
      sorted
        .map(
          (pair) =>
            `view dependency: view ${viewName(pair.view)} depends on unmodeled view ${viewName(
              pair.dependency,
            )}`,
        )
        .join('; '),
      sorted.map((pair) => pair.dependency),
    );
  }
}

/** The schema-qualified name a view dependency diagnostic prints. */
function viewName(identity: ViewIdentity): string {
  return `${identity.schema}.${identity.name}`;
}

function compareViewIdentities(left: ViewIdentity, right: ViewIdentity): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

/** An identity from the JSON map key shared with tables; the caller built the key with `keyOf`. */
function identityFromViewKey(key: string): ViewIdentity {
  const [schema, name] = JSON.parse(key) as [string, string];
  return { schema, name };
}

/** A copy of one dependency fact, independent of the caller's model. */
function copyViewDependency(dependency: ViewDependency): ViewDependency {
  return { kind: dependency.kind, schema: dependency.schema, name: dependency.name };
}

/**
 * Throws `SequenceOwnershipError` unless every target sequence's `ownedBy` resolves against the
 * target model: the owner table first, by schema and name, then the owner column on it. The
 * sequences are walked in identity order, so the reported offender is the smallest dangling
 * identity no matter how the model's array is ordered. Baseline owners are not validated: they
 * only ever become `before` values.
 */
function assertTargetOwnership(target: Model): void {
  const tables = new Map(target.tables.map((table) => [keyOf(table), table]));
  const sequences = [...target.sequences].sort(compareIdentities);

  for (const sequence of sequences) {
    const owner = sequence.ownedBy;
    if (owner === undefined) continue;

    const table = tables.get(keyOf(owner.table));
    if (table === undefined) throw new SequenceOwnershipError(sequence, owner, 'table');
    if (!table.columns.some((column) => column.name === owner.column)) {
      throw new SequenceOwnershipError(sequence, owner, 'column');
    }
  }
}

/** The view-dependency identity keys of `view`; relation facts never participate in ordering. */
function viewDependencyKeys(view: View): readonly string[] {
  const keys = new Set<string>();
  for (const dependency of view.dependsOn ?? []) {
    if (dependency.kind === 'view') keys.add(keyOf(dependency));
  }
  return [...keys];
}

/** The identity carried by any of the three view steps. */
function stepViewIdentity(step: Step): ViewIdentity {
  if (step.kind === 'drop-view' || step.kind === 'create-view' || step.kind === 'replace-view') {
    return step.view;
  }
  throw new Error(`step kind ${step.kind} is not a view step`);
}

/** Every scheduled view's `kind:'view'` fact that its own side's model does not resolve. */
function unmodeledViewDependencies(
  model: Model,
  scheduled: ReadonlySet<string>,
): readonly { readonly view: ViewIdentity; readonly dependency: ViewDependency }[] {
  const present = new Set(model.views.map((view) => keyOf(view)));
  const pairs: { view: ViewIdentity; dependency: ViewDependency }[] = [];
  for (const view of model.views) {
    if (!scheduled.has(keyOf(view))) continue;
    for (const dependency of view.dependsOn ?? []) {
      if (dependency.kind === 'view' && !present.has(keyOf(dependency))) {
        pairs.push({ view, dependency });
      }
    }
  }
  return pairs;
}

/** Transitive dependents of `roots` in a baseline view graph, by identity key. */
function transitiveViewDependents(
  views: readonly View[],
  roots: readonly string[],
): ReadonlySet<string> {
  const dependents = new Map<string, string[]>();
  for (const view of views) {
    const key = keyOf(view);
    for (const dependency of viewDependencyKeys(view)) {
      const list = dependents.get(dependency) ?? [];
      list.push(key);
      dependents.set(dependency, list);
    }
  }
  const found = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const dependent of dependents.get(current) ?? []) {
      if (found.has(dependent)) continue;
      found.add(dependent);
      stack.push(dependent);
    }
  }
  return found;
}

/**
 * A stable topological order of view step identity keys. `dependents-first` places a view after
 * every scheduled view that reads it; `dependencies-first` places a view after every scheduled
 * view it reads. Among simultaneously ready views the smallest identity wins. Keys left over form
 * a cycle, which the caller refuses; unscheduled views never participate.
 */
function orderViewKeys(
  keys: readonly string[],
  graph: ReadonlyMap<string, View>,
  mode: 'dependents-first' | 'dependencies-first',
): { readonly ordered: string[]; readonly cyclic: string[] } {
  const compareKeys = (left: string, right: string): number =>
    compareViewIdentities(identityFromViewKey(left), identityFromViewKey(right));
  const remaining = new Set(keys);
  const ordered: string[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter((key) => {
      const view = graph.get(key);
      if (view === undefined) return true;
      if (mode === 'dependencies-first') {
        return viewDependencyKeys(view).every((dependency) => !remaining.has(dependency));
      }
      for (const candidate of remaining) {
        const candidateView = graph.get(candidate);
        if (candidateView !== undefined && viewDependencyKeys(candidateView).includes(key)) {
          return false;
        }
      }
      return true;
    });
    if (ready.length === 0) break;
    ready.sort(compareKeys);
    const next = ready[0]!;
    remaining.delete(next);
    ordered.push(next);
  }
  return { ordered, cyclic: [...remaining].sort(compareKeys) };
}

/** Orders one view bucket by identity and refuses a cycle among its scheduled members. */
function orderedViewSteps(
  steps: readonly Step[],
  graph: ReadonlyMap<string, View>,
  mode: 'dependents-first' | 'dependencies-first',
): Step[] {
  const byKey = new Map(steps.map((step) => [keyOf(stepViewIdentity(step)), step]));
  const { ordered, cyclic } = orderViewKeys([...byKey.keys()], graph, mode);
  if (cyclic.length > 0) throw ViewDependencyError.cycle(cyclic.map(identityFromViewKey));
  return ordered.map((key) => byKey.get(key)!);
}

/**
 * The plan-time view dependency pass. Drops run dependents-first on the **baseline** graph and
 * creates/replaces dependencies-first on the **target** graph, stable-tie-broken by identity;
 * the index buckets are left where they are, adjacent to their view buckets. A baseline dependent
 * of a recreated view must itself be dropped ahead of the base: one scheduled as a replace is
 * converted to drop+create, while an unchanged one blocks the plan with a typed refusal. Cycle
 * and unmodeled-view checks are scoped to scheduled views only.
 */
function orderViewPhases(
  baseline: Model,
  target: Model,
  application: ChangeApplication,
): { readonly drops: Step[]; readonly creates: Step[]; readonly replaces: Step[] } {
  const drops: Step[] = [...application.viewDrops];
  const creates: Step[] = [...application.viewCreates];
  let replaces: Step[] = [...application.viewReplaces];

  const baselineGraph = new Map(baseline.views.map((view) => [keyOf(view), view]));
  const dropMap = new Map(drops.map((step) => [keyOf(stepViewIdentity(step)), step]));
  const createKeys = new Set(creates.map((step) => keyOf(stepViewIdentity(step))));
  const replaceMap = new Map(replaces.map((step) => [keyOf(stepViewIdentity(step)), step]));
  const compareKeys = (left: string, right: string): number =>
    compareViewIdentities(identityFromViewKey(left), identityFromViewKey(right));
  const recreated = [...dropMap.keys()].filter((key) => createKeys.has(key)).sort(compareKeys);

  // dependent key -> the recreated base it would keep a `_RETURN` dependency on at drop time.
  const blocked = new Map<string, string>();
  for (const base of recreated) {
    for (const dependent of transitiveViewDependents(baseline.views, [base])) {
      if (dropMap.has(dependent)) continue;
      const replacement = replaceMap.get(dependent);
      if (replacement !== undefined) {
        const view = (replacement as Extract<Step, { kind: 'replace-view' }>).view;
        replaces = replaces.filter((step) => step !== replacement);
        replaceMap.delete(dependent);
        const drop: Step = {
          kind: 'drop-view',
          view: copyViewIdentity(view),
          materialized: view.materialized,
        };
        drops.push(drop);
        dropMap.set(dependent, drop);
        creates.push({ kind: 'create-view', view: copyView(view) });
        continue;
      }
      if (!blocked.has(dependent)) blocked.set(dependent, base);
    }
  }
  if (blocked.size > 0) {
    const bases = [...new Set(blocked.values())]
      .map(identityFromViewKey)
      .sort(compareViewIdentities);
    throw ViewDependencyError.blockingDependent(
      bases[0]!,
      [...blocked.keys()].map(identityFromViewKey),
    );
  }

  const dropKeys = new Set(drops.map((step) => keyOf(stepViewIdentity(step))));
  const addKeys = new Set([...creates, ...replaces].map((step) => keyOf(stepViewIdentity(step))));
  const unmodeledBase = unmodeledViewDependencies(baseline, dropKeys);
  if (unmodeledBase.length > 0) throw ViewDependencyError.unmodeled(unmodeledBase);
  const unmodeledTarget = unmodeledViewDependencies(target, addKeys);
  if (unmodeledTarget.length > 0) throw ViewDependencyError.unmodeled(unmodeledTarget);

  const targetGraph = new Map(target.views.map((view) => [keyOf(view), view]));
  return {
    drops: orderedViewSteps(drops, baselineGraph, 'dependents-first'),
    creates: orderedViewSteps(creates, targetGraph, 'dependencies-first'),
    replaces: orderedViewSteps(replaces, targetGraph, 'dependencies-first'),
  };
}

/**
 * The plan-time programmable dependency pass. Creates are ordered dependencies-first and drops
 * dependents-first over one graph per direction, stable-tie-broken by the node's JavaScript
 * string key: a trigger depends on its table and its declared routine, a `DO INSTEAD NOTHING` rule on its
 * table. Edges only join programmable nodes; table ordering is already guaranteed by the phase
 * slots. The ordered nodes are split back into their phase buckets, so a routine create always
 * precedes a trigger create that calls it even when both land in the same phase.
 */
function orderProgrammablePhases(
  baseline: Model,
  application: ChangeApplication,
): ProgrammablePhases {
  const createNodes = programmableNodes(
    [...application.routineCreates, ...application.triggerRuleCreates],
    'create',
    baseline,
  );
  const dropNodes = programmableNodes(
    [...application.triggerRuleDrops, ...application.routineDrops],
    'drop',
    baseline,
  );
  const orderedCreates = orderProgrammableNodes(createNodes);
  const orderedDrops = orderProgrammableNodes(dropNodes);
  return {
    routineCreates: orderedCreates.filter((step) => step.kind === 'create-routine'),
    triggerRuleCreates: orderedCreates.filter(
      (step) => step.kind === 'create-trigger' || step.kind === 'create-rule',
    ),
    triggerRuleDrops: orderedDrops.filter(
      (step) => step.kind === 'drop-trigger' || step.kind === 'drop-rule',
    ),
    routineDrops: orderedDrops.filter((step) => step.kind === 'drop-routine'),
  };
}

/** The four phase buckets the programmable pass orders. */
interface ProgrammablePhases {
  readonly routineCreates: Step[];
  readonly triggerRuleCreates: Step[];
  readonly triggerRuleDrops: Step[];
  readonly routineDrops: Step[];
}

/** One node of the programmable dependency graph: its step and the keys that must precede it. */
interface ProgrammableNode {
  readonly key: string;
  readonly step: Step;
  readonly dependencies: readonly string[];
}

/** The graph key of a programmable step; `undefined` for every other kind. */
function programmableNodeKey(step: Step): string | undefined {
  if (step.kind === 'create-routine' || step.kind === 'drop-routine') {
    return `${step.kind}:${routineIdentityKey(step.routine)}`;
  }
  if (step.kind === 'create-trigger' || step.kind === 'drop-trigger') {
    return `${step.kind}:${programmableIdentityKey(step.trigger)}`;
  }
  if (step.kind === 'create-rule' || step.kind === 'drop-rule') {
    return `${step.kind}:${programmableIdentityKey(step.rule)}`;
  }
  return undefined;
}

/** The unquoted identity a cycle diagnostic prints for one node. */
function programmableNodeLabel(node: ProgrammableNode): string {
  const step = node.step;
  if (step.kind === 'create-routine' || step.kind === 'drop-routine') {
    return `routine ${step.routine.schema}.${step.routine.name}(${step.routine.args.join(', ')})`;
  }
  if (step.kind === 'create-trigger' || step.kind === 'drop-trigger') {
    return `trigger ${step.trigger.table.schema}.${step.trigger.table.name}.${step.trigger.name}`;
  }
  if (step.kind === 'create-rule' || step.kind === 'drop-rule') {
    return `rule ${step.rule.table.schema}.${step.rule.table.name}.${step.rule.name}`;
  }
  throw new Error(`step kind ${step.kind} is not a programmable step`);
}

/**
 * The dependency nodes for one direction. In the create graph a trigger depends on the routine
 * creates that match its `function` name (every overload: the model resolves by name, and
 * depending on all is the safe direction); in the drop graph a routine drop depends on the
 * trigger drops that call it, so the trigger goes first. The baseline supplies the trigger's
 * declared function for a drop, because the drop step carries only the trigger identity.
 */
function programmableNodes(
  steps: readonly Step[],
  mode: 'create' | 'drop',
  baseline: Model,
): ProgrammableNode[] {
  const nodes = new Map<string, { step: Step; dependencies: Set<string> }>();
  for (const step of steps) {
    const key = programmableNodeKey(step);
    if (key === undefined) continue;
    nodes.set(key, { step, dependencies: new Set() });
  }

  /** Routine node keys by unqualified `schema.name`, across every overload. */
  const routineKeys = new Map<string, string[]>();
  for (const [key, node] of nodes) {
    if (node.step.kind !== 'create-routine' && node.step.kind !== 'drop-routine') continue;
    const name = `${node.step.routine.schema}.${node.step.routine.name}`;
    const keys = routineKeys.get(name) ?? [];
    keys.push(key);
    routineKeys.set(name, keys);
  }

  if (mode === 'create') {
    for (const node of nodes.values()) {
      if (node.step.kind !== 'create-trigger') continue;
      const name = `${node.step.trigger.function.schema}.${node.step.trigger.function.name}`;
      for (const routineKey of routineKeys.get(name) ?? []) node.dependencies.add(routineKey);
    }
  } else {
    const baselineTriggers = new Map(
      (baseline.triggers ?? []).map((trigger) => [programmableIdentityKey(trigger), trigger]),
    );
    for (const node of nodes.values()) {
      if (node.step.kind !== 'drop-routine') continue;
      const routineName = `${node.step.routine.schema}.${node.step.routine.name}`;
      for (const [triggerKey, triggerNode] of nodes) {
        if (triggerNode.step.kind !== 'drop-trigger') continue;
        const trigger = baselineTriggers.get(programmableIdentityKey(triggerNode.step.trigger));
        if (trigger === undefined) continue;
        if (`${trigger.function.schema}.${trigger.function.name}` !== routineName) continue;
        node.dependencies.add(triggerKey);
      }
    }
  }

  return [...nodes.entries()].map(([key, node]) => ({
    key,
    step: node.step,
    dependencies: [...node.dependencies],
  }));
}

/**
 * A stable topological order of `keys`: dependencies first, smallest JavaScript string key among
 * the ready nodes. Keys left over when nothing is ready form a cycle and come back sorted for the
 * caller to refuse. Pure, so the cycle branch is testable without a model that can produce one.
 */
export function orderProgrammableKeys(
  keys: readonly string[],
  dependencies: ReadonlyMap<string, readonly string[]>,
): { readonly ordered: string[]; readonly cyclic: string[] } {
  const remaining = new Set(keys);
  const ordered: string[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter((key) =>
      (dependencies.get(key) ?? []).every((dependency) => !remaining.has(dependency)),
    );
    if (ready.length === 0) break;
    ready.sort(compareStrings);
    const next = ready[0]!;
    remaining.delete(next);
    ordered.push(next);
  }
  return { ordered, cyclic: [...remaining].sort(compareStrings) };
}

/**
 * The ordered programmable steps: `orderProgrammableKeys` over the node graph, refusing a cycle.
 */
function orderProgrammableNodes(nodes: readonly ProgrammableNode[]): Step[] {
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const { ordered, cyclic } = orderProgrammableKeys(
    [...byKey.keys()],
    new Map(nodes.map((node) => [node.key, node.dependencies])),
  );
  if (cyclic.length > 0) {
    throw ProgrammableDependencyError.cycle(
      cyclic.map((key) => programmableNodeLabel(byKey.get(key)!)),
    );
  }
  return ordered.map((key) => byKey.get(key)!.step);
}

/**
 * Throws `ProgrammableDependencyError` when a trigger or rule cannot survive the plan: every
 * target trigger and rule must name a target table, and every target trigger must resolve its
 * `function` to a carried routine. PostgreSQL looks a trigger function up by name with zero
 * arguments (`LookupFuncName(funcname, 0, NULL, …)`), so the reference is the zero-argument
 * overload exactly: a surviving trigger whose `f()` is dropped refuses even when another
 * `f(int)` overload survives, and a scheduled create refuses when only `f(int)` exists. A
 * routine missing from both models is an external function the model never carries, so an
 * unchanged trigger calling one stays untouched; a drop needs no resolution. Walked in
 * identity order, so the offender is deterministic.
 */
function assertProgrammableDependencies(
  baseline: Model,
  target: Model,
  application: ChangeApplication,
): void {
  const tables = new Set(target.tables.map(keyOf));
  const routineKey = (routine: {
    readonly schema: string;
    readonly name: string;
    readonly args: readonly string[];
  }): string => `${routine.schema}.${routine.name}(${routine.args.join(', ')})`;
  const routines = new Set((target.routines ?? []).map(routineKey));
  const baselineRoutines = new Set((baseline.routines ?? []).map(routineKey));
  const scheduledTriggers = new Set(
    application.triggerRuleCreates
      .filter(
        (step): step is Extract<Step, { kind: 'create-trigger' }> => step.kind === 'create-trigger',
      )
      .map((step) => programmableIdentityKey(step.trigger)),
  );
  for (const trigger of [...(target.triggers ?? [])].sort(compareProgrammableObjects)) {
    const owner = `trigger ${trigger.table.schema}.${trigger.table.name}.${trigger.name}`;
    if (!tables.has(keyOf(trigger.table))) {
      throw ProgrammableDependencyError.danglingTable(owner, trigger.table);
    }
    const zeroArg = routineKey({ ...trigger.function, args: [] });
    if (routines.has(zeroArg)) continue;
    if (scheduledTriggers.has(programmableIdentityKey(trigger)) || baselineRoutines.has(zeroArg)) {
      throw ProgrammableDependencyError.danglingRoutine(owner, trigger.function);
    }
  }
  for (const rule of [...(target.rules ?? [])].sort(compareProgrammableObjects)) {
    if (tables.has(keyOf(rule.table))) continue;
    throw ProgrammableDependencyError.danglingTable(
      `rule ${rule.table.schema}.${rule.table.name}.${rule.name}`,
      rule.table,
    );
  }
}

/**
 * Refuses a changed trigger whose drop and create land in different transaction groups: a
 * non-transactional step (a concurrent index) between the 4a and 8b slots would commit the drop
 * before the create runs, leaving the trigger absent in between.
 */
function assertTriggerReplacementsTogether(
  steps: readonly Step[],
  groups: readonly TransactionGroup[],
): void {
  const groupOf: number[] = [];
  for (const [groupIndex, group] of groups.entries()) {
    for (let index = group.start; index < group.end; index += 1) groupOf[index] = groupIndex;
  }
  const drops = new Map<string, { index: number; trigger: ProgrammableObjectIdentity }>();
  const creates = new Map<string, number>();
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'drop-trigger') {
      drops.set(programmableIdentityKey(step.trigger), { index, trigger: step.trigger });
    } else if (step.kind === 'create-trigger') {
      creates.set(programmableIdentityKey(step.trigger), index);
    }
  }
  for (const [key, drop] of drops) {
    const create = creates.get(key);
    if (create === undefined) continue;
    if (groupOf[drop.index] !== groupOf[create]) {
      throw ProgrammableDependencyError.splitReplacement(drop.trigger);
    }
  }
}

/** The four ordered parts of one table's policy phase, in D6 order. */
interface PolicyPhaseParts {
  readonly negative: Step[];
  readonly drops: Step[];
  readonly creates: Step[];
  readonly positive: Step[];
}

/** A table's contributions to the early and late policy phases. */
interface PolicyPhaseWork {
  readonly early: PolicyPhaseParts;
  readonly late: PolicyPhaseParts;
}

/** The four row-level-security bits of one table, held until its policy phase is known. */
interface SecurityBits {
  readonly table: TableIdentity;
  forcedOff?: Step;
  enabledOff?: Step;
  enabledOn?: Step;
  forcedOn?: Step;
}

const emptyPolicyPhaseParts = (): PolicyPhaseParts => ({
  negative: [],
  drops: [],
  creates: [],
  positive: [],
});

/** Adds a policy-dependency identity once, keeping discovery order for the pinned refusal. */
function collectPolicyIdentity(target: Set<string>, identity: string): void {
  if (identity.length > 0) target.add(identity);
}

/**
 * Whether an opaque policy expression conservatively names `identity` as a whole identifier.
 * Unquoted and quoted spellings both match, matching is case-insensitive, and only ASCII
 * identifier characters bound a word; over-matching is the safe direction because a missed
 * dependency could place a policy on the wrong side of a DDL phase.
 */
function expressionMentions(expression: string, identity: string): boolean {
  if (identity.length === 0) return false;
  const escaped = identity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'i').test(expression);
}

/**
 * Places every policy and row-level-security step in one of two global insertion points:
 * early, immediately before the table phases, or late, immediately before the comment phase.
 * Each policy's drop and create — or its single in-place alter — travel together into the same
 * phase, so no concurrent index — the plan's only non-transactional kind — can split them. Within
 * a phase, negative security bits (`NO FORCE` before `DISABLE`) precede the policy drops and
 * in-place alters in name order, then the creates, then positive bits (`ENABLE` before `FORCE`).
 * Removed tables contribute nothing.
 *
 * A create whose expression names an identity the plan adds must be late, because that object
 * does not exist yet at the early point. If the same expression also names an identity the plan
 * removes or changes, neither point is safe; the first such policy in plan order is recorded on
 * the plan and the renderer refuses before emitting SQL.
 */
function orderPolicyPhases(
  changes: readonly Change[],
  application: ChangeApplication,
): { readonly early: Step[]; readonly late: Step[]; readonly refusal?: PolicyPhaseRefusal } {
  const addedIdentities = new Set<string>();
  const removedIdentities = new Set<string>();
  for (const change of changes) {
    if (change.kind === 'table-added') {
      collectPolicyIdentity(addedIdentities, change.table.name);
      for (const column of change.table.columns) {
        collectPolicyIdentity(addedIdentities, column.name);
      }
    } else if (change.kind === 'table-removed') {
      collectPolicyIdentity(removedIdentities, change.table.name);
    } else if (change.kind === 'table-changed') {
      for (const member of change.changes) {
        if (member.kind === 'column-added') {
          collectPolicyIdentity(addedIdentities, member.column.name);
        } else if (member.kind === 'column-removed') {
          collectPolicyIdentity(removedIdentities, member.column.name);
        } else if (member.kind === 'column-changed') {
          collectPolicyIdentity(removedIdentities, member.name);
        }
      }
    }
  }

  const addedTableKeys = new Set(
    application.tableCreates
      .filter(
        (step): step is Extract<Step, { kind: 'create-table' }> => step.kind === 'create-table',
      )
      .map((step) => keyOf(step.table)),
  );
  const works = new Map<string, PolicyPhaseWork>();
  const workFor = (table: TableIdentity): PolicyPhaseWork => {
    const key = keyOf(table);
    let work = works.get(key);
    if (work === undefined) {
      work = { early: emptyPolicyPhaseParts(), late: emptyPolicyPhaseParts() };
      works.set(key, work);
    }
    return work;
  };

  let refusal: PolicyPhaseRefusal | undefined;
  for (const record of application.policyChanges) {
    const key = keyOf(record.table);
    if (application.removedTableKeys.has(key)) continue;
    const created = record.after;
    const expression =
      created === undefined ? '' : `${created.using ?? ''}\n${created.withCheck ?? ''}`;
    const addedIdentity = [...addedIdentities].find((identity) =>
      expressionMentions(expression, identity),
    );
    const removedIdentity = [...removedIdentities].find((identity) =>
      expressionMentions(expression, identity),
    );
    const work = workFor(record.table);
    const phase = addedTableKeys.has(key) || addedIdentity !== undefined ? work.late : work.early;
    if (
      created !== undefined &&
      addedIdentity !== undefined &&
      removedIdentity !== undefined &&
      refusal === undefined
    ) {
      refusal = {
        table: copyIdentity(record.table),
        policy: created.name,
        addedIdentity,
        removedIdentity,
      };
    }
    if (record.inPlace === true && record.before !== undefined && record.after !== undefined) {
      phase.drops.push({
        kind: 'alter-policy',
        table: copyIdentity(record.table),
        before: copyPolicy(record.before),
        after: copyPolicy(record.after),
      });
    } else if (record.before !== undefined) {
      phase.drops.push({
        kind: 'drop-policy',
        table: copyIdentity(record.table),
        policy: copyPolicy(record.before),
      });
    }
    if (record.inPlace !== true && record.after !== undefined) {
      phase.creates.push({
        kind: 'create-policy',
        table: copyIdentity(record.table),
        policy: copyPolicy(record.after),
      });
    }
  }

  const securityBits = new Map<string, SecurityBits>();
  for (const change of application.rowLevelSecurityChanges) {
    if (application.removedTableKeys.has(keyOf(change.table))) continue;
    let bits = securityBits.get(keyOf(change.table));
    if (bits === undefined) {
      bits = { table: copyIdentity(change.table) };
      securityBits.set(keyOf(change.table), bits);
    }
    const step: Step = {
      kind: 'alter-row-level-security',
      table: copyIdentity(change.table),
      field: change.field,
      value: change.value,
    };
    if (change.field === 'forced') {
      if (change.value) bits.forcedOn = step;
      else bits.forcedOff = step;
    } else if (change.value) {
      bits.enabledOn = step;
    } else {
      bits.enabledOff = step;
    }
  }
  for (const bits of securityBits.values()) {
    const work = workFor(bits.table);
    const key = keyOf(bits.table);
    const phase =
      addedTableKeys.has(key) || work.late.drops.length > 0 || work.late.creates.length > 0
        ? work.late
        : work.early;
    if (bits.forcedOff !== undefined) phase.negative.push(bits.forcedOff);
    if (bits.enabledOff !== undefined) phase.negative.push(bits.enabledOff);
    if (bits.enabledOn !== undefined) phase.positive.push(bits.enabledOn);
    if (bits.forcedOn !== undefined) phase.positive.push(bits.forcedOn);
  }

  const early: Step[] = [];
  const late: Step[] = [];
  for (const work of works.values()) {
    early.push(
      ...work.early.negative,
      ...work.early.drops,
      ...work.early.creates,
      ...work.early.positive,
    );
    late.push(
      ...work.late.negative,
      ...work.late.drops,
      ...work.late.creates,
      ...work.late.positive,
    );
  }
  return refusal === undefined ? { early, late } : { early, late, refusal };
}

/**
 * The steps from `baseline` to `target`, in dependency-correct order. Returned payloads are
 * independent copies: mutating them never affects the caller's models, and neither input is
 * mutated. Every target sequence's `ownedBy` is validated against the target model before the
 * diff runs; a dangling owner throws `SequenceOwnershipError`. A baseline default-privilege
 * REVOKE scope the target drops or narrows is a no-op: PostgreSQL's default is no grant.
 */
export function plan(baseline: Model, target: Model): Plan {
  assertTargetOwnership(target);
  const changes = diff(baseline, target);

  // A recreated matview owns every index of its identity: the drop destroys the baseline ones
  // and the create must re-create all target ones, including indexes the diff left untouched.
  // Suppress the diff's per-index changes here rather than in `applyChange`, so that seam keeps
  // its signature and its direct callers stay untouched.
  const recreatedViews = new Set(
    changes
      .filter(
        (change): change is Extract<Change, { kind: 'view-changed' }> =>
          change.kind === 'view-changed' &&
          (change.before.materialized || change.after.materialized),
      )
      .map((change) => JSON.stringify([change.view.schema, change.view.name])),
  );
  const changesToApply =
    recreatedViews.size === 0
      ? changes
      : changes.filter((change) => {
          if (
            change.kind !== 'view-index-added' &&
            change.kind !== 'view-index-removed' &&
            change.kind !== 'view-index-changed'
          ) {
            return true;
          }
          const owner = change.owner;
          if (owner.kind !== 'materialized-view') return true;
          return !recreatedViews.has(JSON.stringify([owner.view.schema, owner.view.name]));
        });

  // A generated rewrite carries the target column wholesale, so the application pass needs a
  // lookup from the target model; a hand-built `applyChange` caller may omit it.
  const rewriteTargetColumns = new Map<string, Column>();
  for (const table of target.tables) {
    for (const column of table.columns) {
      rewriteTargetColumns.set(columnKey(table, column.name), column);
    }
  }
  const resolveTargetColumn = (table: TableIdentity, name: string): Column | undefined =>
    rewriteTargetColumns.get(columnKey(table, name));

  const application = emptyChangeApplication();
  for (const change of changesToApply) applyChange(application, change, resolveTargetColumn);
  // Refused source forms on routines, triggers, and rules ride the same terminal refusal
  // phase as a table's markers. Scanning the target (not the diff) covers an otherwise
  // unchanged object whose marker the structural diff never reports.
  application.refusals.push(...programmableRefusalSteps(target));
  assertProgrammableDependencies(baseline, target, application);
  const policyPhases = orderPolicyPhases(changesToApply, application);

  const { drops: tableDrops, breaks } = orderTableDrops(application.removedTables);
  const { drops: dependentKeyDrops, adds: dependentKeyAdds } = dependentForeignKeySteps(
    baseline,
    target,
    application.primaryKeyDrops,
  );

  // The seventh recreate site: a diff-equal foreign key is dropped and re-added when its
  // table's primary key changes, so a comment on it must be asserted again after the add.
  // Primary-key drops were walked in diff order, and each add carries the target payload.
  for (const step of dependentKeyAdds) {
    if (step.kind !== 'add-foreign-key') continue;
    pushRecreateComment(
      application,
      { kind: 'foreign-key', table: step.table, foreignKey: step.foreignKey },
      step.foreignKey.comment,
    );
  }

  // A name-involved column change drops and re-adds the not-null fact, taking its comment away.
  // When the comment itself is unchanged the diff emits no `comment-changed`, so re-assert it
  // against the name the target leaves behind. A comment that did change already has a step in
  // `application.comments`; the terminal phase dedups the two by key, keeping the diff's text.
  const targetColumns = new Map<string, Column>();
  for (const table of target.tables) {
    for (const column of table.columns) {
      targetColumns.set(columnKey(table, column.name), column);
    }
  }
  for (const step of application.notNullAdds) {
    if (step.kind !== 'add-not-null') continue;
    const column = targetColumns.get(columnKey(step.table, step.column));
    if (column?.notNullComment === undefined) continue;
    pushRecreateComment(
      application,
      { kind: 'not-null', table: step.table, column },
      column.notNullComment,
    );
  }

  const columnRemoved = (table: TableIdentity, column: string): boolean =>
    application.removedTableKeys.has(keyOf(table)) ||
    application.removedColumnKeys.has(columnKey(table, column));

  const ownerRemoved = (owner: SequenceOwner): boolean => columnRemoved(owner.table, owner.column);

  const ownershipDetaches: Step[] = [];
  const ownershipAttaches: Step[] = [];
  for (const change of application.ownershipChanges) {
    if (change.before !== undefined && ownerRemoved(change.before)) {
      ownershipDetaches.push({
        kind: 'alter-sequence',
        sequence: change.sequence,
        fields: [{ field: 'ownedBy', before: change.before }],
      });
      if (change.after !== undefined) {
        ownershipAttaches.push({
          kind: 'alter-sequence',
          sequence: copySequenceIdentity(change.sequence),
          fields: [{ field: 'ownedBy', before: change.before, after: change.after }],
        });
      }
    } else {
      ownershipAttaches.push({
        kind: 'alter-sequence',
        sequence: change.sequence,
        fields: [
          {
            field: 'ownedBy',
            ...(change.before === undefined ? {} : { before: change.before }),
            ...(change.after === undefined ? {} : { after: change.after }),
          },
        ],
      });
    }
  }

  // An explicit drop is redundant only when the cascade from the removed owner table or column
  // can actually reach the sequence in the baseline. A malformed baseline whose owner column is
  // absent has nothing for the cascade to detach, so the sequence must be dropped explicitly.
  const baselineOwnerTables = new Map(baseline.tables.map((table) => [keyOf(table), table]));
  const baselineOwnerResolves = (owner: SequenceOwner): boolean => {
    const table = baselineOwnerTables.get(keyOf(owner.table));
    return table !== undefined && table.columns.some((column) => column.name === owner.column);
  };

  const sequenceDrops: Step[] = [];
  for (const removed of application.removedSequences) {
    if (
      removed.ownedBy !== undefined &&
      ownerRemoved(removed.ownedBy) &&
      baselineOwnerResolves(removed.ownedBy)
    ) {
      continue;
    }
    sequenceDrops.push({ kind: 'drop-sequence', sequence: removed.identity });
  }

  const schemaCreates = schemaSteps(baseline, target);
  const viewPhases = orderViewPhases(baseline, target, application);
  const programmable = orderProgrammablePhases(baseline, application);

  const steps: Step[] = [
    ...schemaCreates,
    ...application.extensionCreates,
    ...programmable.routineCreates,
    ...application.identityDrops,
    ...application.sequenceCreates,
    ...ownershipDetaches,
    ...application.viewIndexDrops,
    ...viewPhases.drops,
    ...policyPhases.early,
    ...application.foreignKeyDrops,
    ...dependentKeyDrops,
    ...breaks,
    ...application.indexDrops,
    ...application.checkConstraintDrops,
    ...application.exclusionConstraintDrops,
    ...application.revokeSteps,
    ...application.partitionDetaches,
    ...application.uniqueConstraintDrops,
    ...programmable.triggerRuleDrops,
    ...tableDrops,
    ...application.primaryKeyDrops,
    ...application.columnDrops,
    ...application.tableCreates,
    ...application.columnAdds,
    ...application.notNullDrops,
    ...application.columnAlters,
    ...application.notNullAdds,
    ...application.storageParameterAlters,
    ...application.persistenceAlters,
    ...application.partitionAlters,
    ...application.partitionAttaches,
    ...application.primaryKeyAdds,
    ...application.uniqueConstraintAdds,
    ...application.checkConstraintAdds,
    ...application.exclusionConstraintAdds,
    ...application.indexCreates,
    ...application.foreignKeyAdds,
    ...dependentKeyAdds,
    ...programmable.triggerRuleCreates,
    ...application.grantSteps,
    ...application.ownerAlters,
    ...viewPhases.creates,
    ...viewPhases.replaces,
    ...application.viewIndexCreates,
    ...ownershipAttaches,
    ...application.defaultPrivilegeSteps,
    ...application.optionAlters,
    ...sequenceDrops,
    ...application.identityAdds,
    ...application.identityAlters,
    ...policyPhases.late,
    ...programmable.routineDrops,
    ...commentPhase(application.comments),
    ...application.refusals,
    ...application.extensionAlters,
    ...application.extensionDrops,
  ];

  const groups = groupSteps(steps);
  assertTriggerReplacementsTogether(steps, groups);
  return {
    steps,
    groups,
    ...(policyPhases.refusal === undefined ? {} : { policyRefusal: policyPhases.refusal }),
  };
}

/**
 * One policy's contribution to the two policy phases. A changed policy carries both halves so
 * its drop and create — or its single in-place alter — can never be placed in different groups.
 * `inPlace` is copied from the diff's structural-eligibility marker: it selects the alter step
 * without changing the expression analysis that chooses the phase.
 */
export interface PolicyChangeApplication {
  readonly table: TableIdentity;
  readonly kind: 'added' | 'removed' | 'changed';
  readonly before?: Policy;
  readonly after?: Policy;
  readonly inPlace?: true;
}

/** One row-level-security bit the target states differently from the baseline. */
export interface RowLevelSecurityChange {
  readonly table: TableIdentity;
  readonly field: 'enabled' | 'forced';
  readonly value: boolean;
}

/**
 * The buckets `plan` writes while expanding every `Change` into steps: the write side of the
 * change application pass, exposed with `emptyChangeApplication` and `applyChange` as an
 * internal test seam. `plan` builds one application, applies the whole diff through
 * `applyChange`, then reads the buckets in the post-loop to order, suppress, and phase the
 * steps. Not package API: the barrel never re-exports the values, and this seam validates
 * nothing — `diff` never emits a kind or field outside the unions below, so unknown values
 * here are fabricated detectors, not pipeline input. #50 extends this seam.
 */
export interface ChangeApplication {
  readonly foreignKeyDrops: Step[];
  readonly primaryKeyDrops: Step[];
  readonly columnDrops: Step[];
  /** Removed tables, held with their payload until table phase 5 orders the drops. */
  readonly removedTables: RemovedTable[];
  readonly tableCreates: Step[];
  readonly columnAdds: Step[];
  /** The name-involved not-null drops, bracketing the column alterations. */
  readonly notNullDrops: Step[];
  readonly columnAlters: Step[];
  /** The name-involved not-null adds, bracketing the column alterations. */
  readonly notNullAdds: Step[];
  /** The storage-parameter alters, first in table phase 13, before the persistence alters. */
  readonly storageParameterAlters: Step[];
  /** The persistence alters, after the not-null adds and before the primary-key adds. */
  readonly persistenceAlters: Step[];
  /** Plain and non-transactional detaches, before the table drops. */
  readonly partitionDetaches: Step[];
  /** Partitioning descriptor alters, after the persistence alters. */
  readonly partitionAlters: Step[];
  /** Attachments of tables to their parents, after the partitioning alters. */
  readonly partitionAttaches: Step[];
  /** Verbatim refused-form markers, including those on otherwise unchanged tables. */
  readonly refusals: Step[];
  readonly primaryKeyAdds: Step[];
  readonly foreignKeyAdds: Step[];
  readonly uniqueConstraintDrops: Step[];
  readonly uniqueConstraintAdds: Step[];
  readonly checkConstraintDrops: Step[];
  readonly checkConstraintAdds: Step[];
  readonly exclusionConstraintDrops: Step[];
  readonly exclusionConstraintAdds: Step[];
  readonly indexDrops: Step[];
  readonly indexCreates: Step[];
  /** Policy additions, removals, and changes, held until their phase is known. */
  readonly policyChanges: PolicyChangeApplication[];
  /** Row-level-security bit flips, held until their phase is known. */
  readonly rowLevelSecurityChanges: RowLevelSecurityChange[];
  readonly identityDrops: Step[];
  readonly identityAdds: Step[];
  readonly identityAlters: Step[];
  readonly sequenceCreates: Step[];
  readonly optionAlters: Step[];
  /** Added extensions, first in the plan. */
  readonly extensionCreates: Step[];
  /** Changed extensions, after every comment and before the removals. */
  readonly extensionAlters: Step[];
  /** Removed extensions, last in the plan. */
  readonly extensionDrops: Step[];
  /** Dropped indexes of kept or recreated matviews, ahead of the view drops in phase 5. */
  readonly viewIndexDrops: Step[];
  /** Removed views and the drop half of rewritten ones, before the table phases. */
  readonly viewDrops: Step[];
  /** Added views and the create half of rewritten ones, after the table phases. */
  readonly viewCreates: Step[];
  /** Created indexes of added, recreated, or kept matviews, after the view creates in phase 7. */
  readonly viewIndexCreates: Step[];
  /** Changed plain views, applied with `CREATE OR REPLACE VIEW` after the table phases. */
  readonly viewReplaces: Step[];
  /** Added and changed routines, first in global phase 1c. */
  readonly routineCreates: Step[];
  /** Removed routines, in global phase 12a immediately before the comments. */
  readonly routineDrops: Step[];
  /** Trigger and rule drops, dependents-first, in global phase 4a. */
  readonly triggerRuleDrops: Step[];
  /** Trigger and rule creates, dependencies-first, in global phase 8b. */
  readonly triggerRuleCreates: Step[];
  /** Baseline-only grants on kept tables and sequences, in table phase 3b. */
  readonly revokeSteps: Step[];
  /** Target-only grants on tables and sequences, in table phase 18b. */
  readonly grantSteps: Step[];
  /** Role-owner alters on tables and sequences, in table phase 18b after the grants. */
  readonly ownerAlters: Step[];
  /** Target default-privilege scopes, in global phase 8a. */
  readonly defaultPrivilegeSteps: Step[];
  /**
   * Every comment step: the diff's `comment-changed` changes and the recreate re-assertions
   * alike. `plan` keeps this bucket out of every other one, so the terminal phase owns every
   * comment statement.
   */
  readonly comments: Step[];
  /** A changed sequence's ownership, held until the plan knows which owners it removes. */
  readonly ownershipChanges: SequenceOwnershipChange[];
  /** A removed sequence, held until the plan knows whether its owner's drop cascades it. */
  readonly removedSequences: RemovedSequence[];
  /** The removed tables' keys, for the post-loop owner-removal test. */
  readonly removedTableKeys: Set<string>;
  /** The removed columns' keys, for the post-loop owner-removal test. */
  readonly removedColumnKeys: Set<string>;
}

/**
 * A fresh `ChangeApplication` with independent arrays and sets, so separate applications never
 * share bucket state. Internal test seam, see `ChangeApplication`.
 */
export function emptyChangeApplication(): ChangeApplication {
  return {
    foreignKeyDrops: [],
    primaryKeyDrops: [],
    columnDrops: [],
    removedTables: [],
    tableCreates: [],
    columnAdds: [],
    notNullDrops: [],
    columnAlters: [],
    notNullAdds: [],
    storageParameterAlters: [],
    persistenceAlters: [],
    partitionDetaches: [],
    partitionAlters: [],
    partitionAttaches: [],
    refusals: [],
    primaryKeyAdds: [],
    foreignKeyAdds: [],
    uniqueConstraintDrops: [],
    uniqueConstraintAdds: [],
    checkConstraintDrops: [],
    checkConstraintAdds: [],
    exclusionConstraintDrops: [],
    exclusionConstraintAdds: [],
    indexDrops: [],
    indexCreates: [],
    policyChanges: [],
    rowLevelSecurityChanges: [],
    identityDrops: [],
    identityAdds: [],
    identityAlters: [],
    sequenceCreates: [],
    optionAlters: [],
    extensionCreates: [],
    extensionAlters: [],
    extensionDrops: [],
    viewIndexDrops: [],
    viewDrops: [],
    viewCreates: [],
    viewIndexCreates: [],
    viewReplaces: [],
    routineCreates: [],
    routineDrops: [],
    triggerRuleDrops: [],
    triggerRuleCreates: [],
    revokeSteps: [],
    grantSteps: [],
    ownerAlters: [],
    defaultPrivilegeSteps: [],
    comments: [],
    ownershipChanges: [],
    removedSequences: [],
    removedTableKeys: new Set<string>(),
    removedColumnKeys: new Set<string>(),
  };
}

/**
 * Applies one `Change` to `application`: it writes exactly the buckets `plan` reads after the
 * loop, with the same copies and in the same order. Internal test seam, see
 * `ChangeApplication`.
 */
/** An independent copy of a privilege step's object identity. */
function copyPrivilegeTarget(object: ObjectPrivilegeTarget): ObjectPrivilegeTarget {
  switch (object.kind) {
    case 'table':
      return { kind: 'table', table: copyIdentity(object.table) };
    case 'sequence':
      return { kind: 'sequence', sequence: copySequenceIdentity(object.sequence) };
    case 'routine':
      return { kind: 'routine', routine: copyRoutineReference(object.routine) };
  }
}

/**
 * Emits one revoke per baseline-only grant and one grant per target-only grant. Both lists are
 * canonical, so equality uses the shared grant comparator: `ALL` and an explicit list stay
 * distinct, and a grant present on both sides is never re-sent.
 */
function addPrivilegeSteps(
  application: ChangeApplication,
  object: ObjectPrivilegeTarget,
  before: readonly Grant[] | undefined,
  after: readonly Grant[] | undefined,
): void {
  const baseline = before ?? [];
  const target = after ?? [];
  for (const grant of baseline) {
    if (!target.some((candidate) => compareGrants(candidate, grant) === 0)) {
      application.revokeSteps.push({
        kind: 'revoke',
        object: copyPrivilegeTarget(object),
        grant: copyStepPayload(grant),
      });
    }
  }
  for (const grant of target) {
    if (!baseline.some((candidate) => compareGrants(candidate, grant) === 0)) {
      application.grantSteps.push({
        kind: 'grant',
        object: copyPrivilegeTarget(object),
        grant: copyStepPayload(grant),
      });
    }
  }
}

/** Emits a target role-owner alter when the target states one; removing an owner is a no-op. */
function addOwnerStep(
  application: ChangeApplication,
  object: ObjectPrivilegeTarget,
  owner: string | undefined,
): void {
  if (owner === undefined) return;
  application.ownerAlters.push({
    kind: 'alter-owner',
    object: copyPrivilegeTarget(object),
    owner,
  });
}

/** Whether two routine privileges address the same grantee, privilege list, and columns. */
function sameRoutinePrivilegeTarget(left: RoutinePrivilege, right: RoutinePrivilege): boolean {
  return compareGrants({ ...left, grantOption: false }, { ...right, grantOption: false }) === 0;
}

/**
 * Emits one step per routine privilege that differs, honouring the explicit `action`: a
 * baseline-only `grant` is revoked and a baseline-only `revoke` marker is re-granted (it
 * materialized a NULL ACL's missing default), while a target-only entry applies its own action.
 * When only the action flipped on one privilege shape, the target entry alone emits its step,
 * so the pair is one REVOKE or GRANT, never two. Revokes land in table phase 3b, grants in 18b,
 * like table and sequence privileges.
 */
function addRoutinePrivilegeSteps(
  application: ChangeApplication,
  routine: RoutineReference,
  before: readonly RoutinePrivilege[] | undefined,
  after: readonly RoutinePrivilege[] | undefined,
): void {
  const baseline = canonicalRoutinePrivileges(before ?? []);
  const target = canonicalRoutinePrivileges(after ?? []);
  const emit = (privilege: RoutinePrivilege, action: 'grant' | 'revoke'): void => {
    const object: ObjectPrivilegeTarget = {
      kind: 'routine',
      routine: copyRoutineReference(routine),
    };
    const grant: Grant = {
      grantee: privilege.grantee,
      privileges: privilege.privileges === 'ALL' ? 'ALL' : [...privilege.privileges],
      ...(privilege.columns === undefined ? {} : { columns: [...privilege.columns] }),
      ...(privilege.grantOption === undefined ? {} : { grantOption: privilege.grantOption }),
    };
    if (action === 'revoke') {
      application.revokeSteps.push({ kind: 'revoke', object, grant });
    } else {
      application.grantSteps.push({ kind: 'grant', object, grant });
    }
  };
  for (const privilege of baseline) {
    if (target.some((candidate) => compareRoutinePrivileges(candidate, privilege) === 0)) continue;
    // A flipped action is emitted once, by the target loop below.
    if (
      target.some(
        (candidate) =>
          candidate.action !== privilege.action && sameRoutinePrivilegeTarget(candidate, privilege),
      )
    ) {
      continue;
    }
    emit(privilege, privilege.action === 'grant' ? 'revoke' : 'grant');
  }
  for (const privilege of target) {
    if (baseline.some((candidate) => compareRoutinePrivileges(candidate, privilege) === 0))
      continue;
    emit(privilege, privilege.action);
  }
}

/** The scope identity of a default privilege: roles, schemas, object type, and action. */
function defaultPrivilegeScopeKey(privilege: DefaultPrivilege): string {
  return JSON.stringify([
    privilege.roles ?? null,
    privilege.schemas ?? null,
    privilege.objectType,
    privilege.kind,
  ]);
}

/** A scope's fields with no grants, so each step can carry exactly one grant. */
function defaultPrivilegeScopeOf(privilege: DefaultPrivilege): DefaultPrivilege {
  return {
    ...(privilege.roles === undefined ? {} : { roles: [...privilege.roles] }),
    ...(privilege.schemas === undefined ? {} : { schemas: [...privilege.schemas] }),
    objectType: privilege.objectType,
    kind: privilege.kind,
    grants: [],
  };
}

/** One `alter-default-privileges` step naming a scope and a single grant. */
function defaultPrivilegeStep(
  scope: DefaultPrivilege,
  action: 'grant' | 'revoke',
  grant: Grant,
): Step {
  return {
    kind: 'alter-default-privileges',
    privilege: {
      ...defaultPrivilegeScopeOf(scope),
      kind: action,
      grants: [copyStepPayload(grant)],
    },
  };
}

/**
 * The phase-8a steps that converge baseline default privileges to the target. A baseline-only
 * grant scope is revoked one grant at a time; a target-only scope is emitted as declared; a scope
 * on both sides revokes removed grants before granting additions. A baseline REVOKE scope that the
 * target drops — or grants it no longer revokes — is skipped: there is no server default to undo.
 */
function defaultPrivilegeSteps(
  before: readonly DefaultPrivilege[],
  after: readonly DefaultPrivilege[],
): readonly Step[] {
  const baselineScopes = new Map(
    before.map((scope) => [defaultPrivilegeScopeKey(scope), scope] as const),
  );
  const targetScopes = new Map(
    after.map((scope) => [defaultPrivilegeScopeKey(scope), scope] as const),
  );
  const scopes = [
    ...new Map(
      [...before, ...after].map(
        (scope) => [defaultPrivilegeScopeKey(scope), defaultPrivilegeScopeOf(scope)] as const,
      ),
    ).values(),
  ].sort(compareDefaultPrivileges);

  const steps: Step[] = [];
  for (const scope of scopes) {
    const key = defaultPrivilegeScopeKey(scope);
    const initial = baselineScopes.get(key);
    const final = targetScopes.get(key);
    if (initial === undefined && final !== undefined) {
      for (const grant of final.grants) steps.push(defaultPrivilegeStep(final, final.kind, grant));
      continue;
    }
    if (initial !== undefined && final === undefined) {
      if (initial.kind === 'grant') {
        for (const grant of initial.grants)
          steps.push(defaultPrivilegeStep(initial, 'revoke', grant));
      }
      continue;
    }
    if (initial === undefined || final === undefined) continue;

    const removed = initial.grants.filter(
      (grant) => !final.grants.some((other) => compareGrants(grant, other) === 0),
    );
    const added = final.grants.filter(
      (grant) => !initial.grants.some((other) => compareGrants(grant, other) === 0),
    );
    if (initial.kind === 'grant') {
      for (const grant of removed) steps.push(defaultPrivilegeStep(initial, 'revoke', grant));
    }
    for (const grant of added) steps.push(defaultPrivilegeStep(final, final.kind, grant));
  }
  return steps;
}

export function applyChange(
  application: ChangeApplication,
  change: Change,
  resolveTargetColumn?: (table: TableIdentity, name: string) => Column | undefined,
): void {
  switch (change.kind) {
    case 'table-removed': {
      application.removedTables.push({
        identity: copyIdentity(change.table),
        table: copyTable(change.table),
      });
      application.removedTableKeys.add(keyOf(change.table));
      break;
    }
    case 'table-added': {
      application.tableCreates.push({
        kind: 'create-table',
        table: copyTableForCreate(change.table),
      });
      for (const foreignKey of change.table.foreignKeys) {
        application.foreignKeyAdds.push({
          kind: 'add-foreign-key',
          table: copyIdentity(change.table),
          foreignKey: copyForeignKey(foreignKey),
        });
      }
      for (const uniqueConstraint of change.table.uniqueConstraints) {
        application.uniqueConstraintAdds.push({
          kind: 'add-unique-constraint',
          table: copyIdentity(change.table),
          uniqueConstraint: copyUniqueConstraint(uniqueConstraint),
        });
      }
      for (const checkConstraint of change.table.checkConstraints) {
        application.checkConstraintAdds.push({
          kind: 'add-check-constraint',
          table: copyIdentity(change.table),
          checkConstraint: copyCheckConstraint(checkConstraint),
        });
      }
      for (const exclusionConstraint of change.table.exclusionConstraints ?? []) {
        application.exclusionConstraintAdds.push({
          kind: 'add-exclusion-constraint',
          table: copyIdentity(change.table),
          exclusionConstraint: copyExclusionConstraint(exclusionConstraint),
        });
      }
      for (const index of change.table.indexes) {
        application.indexCreates.push(indexCreateStep(tableOwner(change.table), index));
      }
      for (const column of change.table.columns) {
        if (column.identity === undefined) continue;
        application.identityAdds.push({
          kind: 'add-identity',
          table: copyIdentity(change.table),
          name: column.name,
          identity: copyColumnIdentity(column.identity),
        });
      }
      if (change.table.partitionOf !== undefined) {
        application.partitionAttaches.push(attachStep(change.table, change.table.partitionOf));
      }
      application.refusals.push(...refusalSteps(change.table));
      // A created table has no baseline policies or flags, so every carried declaration needs
      // its own step. The phases are assigned later, once the plan knows the whole diff.
      for (const policy of canonicalPolicies(change.table.policies)) {
        application.policyChanges.push({
          table: copyIdentity(change.table),
          kind: 'added',
          after: copyPolicy(policy),
        });
      }
      const security = canonicalRowLevelSecurity(change.table.rowLevelSecurity);
      // A new table already has both bits false, so only a true bit needs an alter step.
      if (security?.enabled === true) {
        application.rowLevelSecurityChanges.push({
          table: copyIdentity(change.table),
          field: 'enabled',
          value: true,
        });
      }
      if (security?.forced === true) {
        application.rowLevelSecurityChanges.push({
          table: copyIdentity(change.table),
          field: 'forced',
          value: true,
        });
      }
      break;
    }
    case 'table-changed': {
      for (const tableChange of change.changes) {
        switch (tableChange.kind) {
          case 'column-removed': {
            application.columnDrops.push({
              kind: 'drop-column',
              table: copyIdentity(change.table),
              column: copyColumn(tableChange.column),
            });
            application.removedColumnKeys.add(columnKey(change.table, tableChange.column.name));
            break;
          }
          case 'column-added': {
            application.columnAdds.push({
              kind: 'add-column',
              table: copyIdentity(change.table),
              column: copyColumn(tableChange.column),
            });
            if (tableChange.column.identity !== undefined) {
              application.identityAdds.push({
                kind: 'add-identity',
                table: copyIdentity(change.table),
                name: tableChange.column.name,
                identity: copyColumnIdentity(tableChange.column.identity),
              });
            }
            break;
          }
          case 'column-changed': {
            // A generation expression cannot be altered in place. Any difference in it —
            // expression, stored flag, or presence — drops and re-adds the whole target column
            // in table phases 7 and 9. Every other field step for the column is suppressed: an
            // ALTER, a name-involved not-null drop, or a named not-null add would address a
            // column that the rewrite replaced, or one whose name it changed.
            if (tableChange.fields.some((field) => field.field === 'generated')) {
              const targetColumn = resolveTargetColumn?.(change.table, tableChange.name);
              if (targetColumn === undefined) {
                throw new Error(
                  `generated rewrite of ${change.table.schema}.${change.table.name}.${tableChange.name} has no target column`,
                );
              }
              application.columnDrops.push({
                kind: 'drop-column',
                table: copyIdentity(change.table),
                column: copyColumn(targetColumn),
              });
              application.columnAdds.push({
                kind: 'add-column',
                table: copyIdentity(change.table),
                column: copyColumn(targetColumn),
              });
              break;
            }
            const nameInvolved = tableChange.fields.some((field) => field.field === 'notNullName');
            const remaining: ColumnFieldChange[] = [];
            if (nameInvolved) {
              // A name-involved change consumes both not-null fields: the names ride the new
              // steps, and the not-null facts default to true when the `notNull` field is
              // absent (a name-only change leaves the column's nullability alone).
              let beforeNotNull = true;
              let afterNotNull = true;
              let beforeName: string | undefined;
              let afterName: string | undefined;
              for (const field of tableChange.fields) {
                if (field.field === 'notNullName') {
                  beforeName = field.before;
                  afterName = field.after;
                } else if (field.field === 'notNull') {
                  beforeNotNull = field.before;
                  afterNotNull = field.after;
                } else {
                  remaining.push(field);
                }
              }
              if (beforeNotNull) {
                application.notNullDrops.push({
                  kind: 'drop-not-null',
                  table: copyIdentity(change.table),
                  column: tableChange.name,
                  ...(beforeName === undefined ? {} : { name: beforeName }),
                });
              }
              if (afterNotNull) {
                application.notNullAdds.push({
                  kind: 'add-not-null',
                  table: copyIdentity(change.table),
                  column: tableChange.name,
                  ...(afterName === undefined ? {} : { name: afterName }),
                });
              }
            } else {
              remaining.push(...tableChange.fields);
            }
            if (remaining.length > 0) {
              application.columnAlters.push({
                kind: 'alter-column',
                table: copyIdentity(change.table),
                name: tableChange.name,
                fields: remaining.map(copyFieldChange),
                ...(tableChange.attributes === undefined
                  ? {}
                  : { attributes: copyStepPayload(tableChange.attributes) }),
              });
            }
            const identityChange = tableChange.identity;
            if (identityChange !== undefined) {
              switch (identityChange.kind) {
                case 'added':
                  application.identityAdds.push({
                    kind: 'add-identity',
                    table: copyIdentity(change.table),
                    name: tableChange.name,
                    identity: copyColumnIdentity(identityChange.identity),
                  });
                  break;
                case 'removed':
                  application.identityDrops.push({
                    kind: 'drop-identity',
                    table: copyIdentity(change.table),
                    name: tableChange.name,
                  });
                  break;
                case 'recreated':
                  application.identityDrops.push({
                    kind: 'drop-identity',
                    table: copyIdentity(change.table),
                    name: tableChange.name,
                  });
                  application.identityAdds.push({
                    kind: 'add-identity',
                    table: copyIdentity(change.table),
                    name: tableChange.name,
                    identity: copyColumnIdentity(identityChange.identity),
                  });
                  // The drop takes the implicit sequence and its comment away, so a stated
                  // comment is re-asserted after the replacement identity exists.
                  pushRecreateComment(
                    application,
                    {
                      kind: 'identity-sequence',
                      table: change.table,
                      column: tableChange.name,
                      ...(identityChange.identity.sequenceName === undefined
                        ? {}
                        : { sequenceName: identityChange.identity.sequenceName }),
                    },
                    identityChange.identity.comment,
                  );
                  break;
                case 'changed':
                  if (identityChange.fields.length > 0) {
                    application.identityAlters.push({
                      kind: 'alter-identity',
                      table: copyIdentity(change.table),
                      name: tableChange.name,
                      fields: identityChange.fields.map(copyIdentityFieldChange),
                    });
                  }
                  break;
                default:
                  assertNever(identityChange, 'identity change kind');
              }
            }
            break;
          }
          case 'primary-key-removed': {
            application.primaryKeyDrops.push({
              kind: 'drop-primary-key',
              table: copyIdentity(change.table),
              primaryKey: copyPrimaryKey(tableChange.primaryKey),
            });
            break;
          }
          case 'primary-key-added': {
            application.primaryKeyAdds.push({
              kind: 'add-primary-key',
              table: copyIdentity(change.table),
              primaryKey: copyPrimaryKey(tableChange.primaryKey),
            });
            break;
          }
          case 'primary-key-changed': {
            application.primaryKeyDrops.push({
              kind: 'drop-primary-key',
              table: copyIdentity(change.table),
              primaryKey: copyPrimaryKey(tableChange.before),
            });
            application.primaryKeyAdds.push({
              kind: 'add-primary-key',
              table: copyIdentity(change.table),
              primaryKey: copyPrimaryKey(tableChange.after),
            });
            pushRecreateComment(
              application,
              {
                kind: 'primary-key',
                table: change.table,
                primaryKey: tableChange.after,
              },
              tableChange.after.comment,
            );
            break;
          }
          case 'foreign-key-removed': {
            application.foreignKeyDrops.push({
              kind: 'drop-foreign-key',
              table: copyIdentity(change.table),
              foreignKey: copyForeignKey(tableChange.foreignKey),
            });
            break;
          }
          case 'foreign-key-added': {
            application.foreignKeyAdds.push({
              kind: 'add-foreign-key',
              table: copyIdentity(change.table),
              foreignKey: copyForeignKey(tableChange.foreignKey),
            });
            break;
          }
          case 'foreign-key-changed': {
            application.foreignKeyDrops.push({
              kind: 'drop-foreign-key',
              table: copyIdentity(change.table),
              foreignKey: copyForeignKey(tableChange.before),
            });
            application.foreignKeyAdds.push({
              kind: 'add-foreign-key',
              table: copyIdentity(change.table),
              foreignKey: copyForeignKey(tableChange.after),
            });
            pushRecreateComment(
              application,
              { kind: 'foreign-key', table: change.table, foreignKey: tableChange.after },
              tableChange.after.comment,
            );
            break;
          }
          case 'unique-constraint-removed': {
            application.uniqueConstraintDrops.push({
              kind: 'drop-unique-constraint',
              table: copyIdentity(change.table),
              uniqueConstraint: copyUniqueConstraint(tableChange.uniqueConstraint),
            });
            break;
          }
          case 'unique-constraint-added': {
            application.uniqueConstraintAdds.push({
              kind: 'add-unique-constraint',
              table: copyIdentity(change.table),
              uniqueConstraint: copyUniqueConstraint(tableChange.uniqueConstraint),
            });
            break;
          }
          case 'unique-constraint-changed': {
            application.uniqueConstraintDrops.push({
              kind: 'drop-unique-constraint',
              table: copyIdentity(change.table),
              uniqueConstraint: copyUniqueConstraint(tableChange.before),
            });
            application.uniqueConstraintAdds.push({
              kind: 'add-unique-constraint',
              table: copyIdentity(change.table),
              uniqueConstraint: copyUniqueConstraint(tableChange.after),
            });
            pushRecreateComment(
              application,
              {
                kind: 'unique-constraint',
                table: change.table,
                uniqueConstraint: tableChange.after,
              },
              tableChange.after.comment,
            );
            break;
          }
          case 'check-constraint-removed': {
            application.checkConstraintDrops.push({
              kind: 'drop-check-constraint',
              table: copyIdentity(change.table),
              checkConstraint: copyCheckConstraint(tableChange.checkConstraint),
            });
            break;
          }
          case 'check-constraint-added': {
            application.checkConstraintAdds.push({
              kind: 'add-check-constraint',
              table: copyIdentity(change.table),
              checkConstraint: copyCheckConstraint(tableChange.checkConstraint),
            });
            break;
          }
          case 'check-constraint-changed': {
            application.checkConstraintDrops.push({
              kind: 'drop-check-constraint',
              table: copyIdentity(change.table),
              checkConstraint: copyCheckConstraint(tableChange.before),
            });
            application.checkConstraintAdds.push({
              kind: 'add-check-constraint',
              table: copyIdentity(change.table),
              checkConstraint: copyCheckConstraint(tableChange.after),
            });
            pushRecreateComment(
              application,
              {
                kind: 'check-constraint',
                table: change.table,
                checkConstraint: tableChange.after,
              },
              tableChange.after.comment,
            );
            break;
          }
          case 'exclusion-constraint-removed': {
            application.exclusionConstraintDrops.push({
              kind: 'drop-exclusion-constraint',
              table: copyIdentity(change.table),
              exclusionConstraint: copyExclusionConstraint(tableChange.exclusionConstraint),
            });
            break;
          }
          case 'exclusion-constraint-added': {
            application.exclusionConstraintAdds.push({
              kind: 'add-exclusion-constraint',
              table: copyIdentity(change.table),
              exclusionConstraint: copyExclusionConstraint(tableChange.exclusionConstraint),
            });
            break;
          }
          case 'exclusion-constraint-changed': {
            application.exclusionConstraintDrops.push({
              kind: 'drop-exclusion-constraint',
              table: copyIdentity(change.table),
              exclusionConstraint: copyExclusionConstraint(tableChange.before),
            });
            application.exclusionConstraintAdds.push({
              kind: 'add-exclusion-constraint',
              table: copyIdentity(change.table),
              exclusionConstraint: copyExclusionConstraint(tableChange.after),
            });
            pushRecreateComment(
              application,
              {
                kind: 'exclusion-constraint',
                table: change.table,
                exclusionConstraint: tableChange.after,
              },
              tableChange.after.comment,
            );
            break;
          }
          case 'index-removed': {
            application.indexDrops.push(indexDropStep(tableOwner(change.table), tableChange.index));
            break;
          }
          case 'index-added': {
            application.indexCreates.push(
              indexCreateStep(tableOwner(change.table), tableChange.index),
            );
            break;
          }
          case 'index-changed': {
            application.indexDrops.push(
              indexDropStep(tableOwner(change.table), tableChange.before),
            );
            application.indexCreates.push(
              indexCreateStep(tableOwner(change.table), tableChange.after),
            );
            pushRecreateComment(
              application,
              { kind: 'index', table: change.table, index: tableChange.after },
              tableChange.after.comment,
            );
            break;
          }
          case 'policy-added': {
            application.policyChanges.push({
              table: copyIdentity(change.table),
              kind: 'added',
              after: copyPolicy(tableChange.policy),
            });
            break;
          }
          case 'policy-removed': {
            application.policyChanges.push({
              table: copyIdentity(change.table),
              kind: 'removed',
              before: copyPolicy(tableChange.policy),
            });
            break;
          }
          case 'policy-changed': {
            // One record for both halves: the phase pass keeps the drop beside its create.
            application.policyChanges.push({
              table: copyIdentity(change.table),
              kind: 'changed',
              before: copyPolicy(tableChange.before),
              after: copyPolicy(tableChange.after),
              ...(tableChange.inPlace === true ? { inPlace: true as const } : {}),
            });
            break;
          }
          case 'row-level-security-changed': {
            for (const field of ['enabled', 'forced'] as const) {
              const before = tableChange.before?.[field] ?? false;
              const after = tableChange.after?.[field] ?? false;
              if (before === after) continue;
              application.rowLevelSecurityChanges.push({
                table: copyIdentity(change.table),
                field,
                value: after,
              });
            }
            break;
          }
          case 'storage-parameters-changed': {
            const before = tableChange.before;
            const after = tableChange.after;
            const set: Record<string, string> = {};
            for (const key of Object.keys(after).sort(compareStrings)) {
              if (before[key] !== after[key]) set[key] = after[key]!;
            }
            const reset = Object.keys(before)
              .filter((key) => !(key in after))
              .sort(compareStrings);
            if (Object.keys(set).length > 0 || reset.length > 0) {
              application.storageParameterAlters.push({
                kind: 'alter-storage-parameters',
                table: copyIdentity(change.table),
                set,
                reset,
              });
            }
            break;
          }
          case 'persistence-changed': {
            application.persistenceAlters.push({
              kind: 'alter-persistence',
              table: copyIdentity(change.table),
              ...(tableChange.after === undefined ? {} : { persistence: tableChange.after }),
            });
            break;
          }
          case 'partition-changed': {
            application.partitionAlters.push({
              kind: 'alter-partitioning',
              table: copyIdentity(change.table),
              ...(tableChange.after === undefined
                ? {}
                : { partition: copyStepPayload(tableChange.after) }),
            });
            break;
          }
          case 'partition-membership-changed': {
            if (tableChange.before !== undefined) {
              application.partitionDetaches.push({
                kind: 'detach-partition',
                table: copyIdentity(change.table),
                parent: copyIdentity(tableChange.before.parent),
                mode: 'plain',
              });
            }
            if (tableChange.after !== undefined) {
              application.partitionAttaches.push(attachStep(change.table, tableChange.after));
            }
            break;
          }
          case 'partition-detach': {
            application.partitionDetaches.push({
              kind: 'detach-partition',
              table: copyIdentity(change.table),
              parent: copyIdentity(tableChange.parent),
              mode: tableChange.mode ?? 'plain',
            });
            break;
          }
          case 'unsupported-form': {
            application.refusals.push({
              kind: 'refuse-unsupported-form',
              identity: copyIdentity(change.table),
              form: tableChange.form,
              detail: tableChange.detail,
              position: copyStepPayload(tableChange.position),
            });
            break;
          }
          case 'owner-changed': {
            addOwnerStep(application, { kind: 'table', table: change.table }, tableChange.after);
            break;
          }
          case 'privileges-changed': {
            addPrivilegeSteps(
              application,
              { kind: 'table', table: change.table },
              tableChange.before,
              tableChange.after,
            );
            break;
          }
          default:
            assertNever(tableChange, 'table change kind');
        }
      }
      break;
    }
    case 'sequence-added': {
      application.sequenceCreates.push({
        kind: 'create-sequence',
        sequence: copySequenceWithoutOwner(change.sequence),
      });
      if (change.sequence.ownedBy !== undefined) {
        application.ownershipChanges.push({
          sequence: copySequenceIdentity(change.sequence),
          after: copyOwner(change.sequence.ownedBy),
        });
      }
      break;
    }
    case 'sequence-removed': {
      application.removedSequences.push({
        identity: copySequenceIdentity(change.sequence),
        ...(change.sequence.ownedBy === undefined
          ? {}
          : { ownedBy: copyOwner(change.sequence.ownedBy) }),
      });
      break;
    }
    case 'sequence-changed': {
      const identity = copySequenceIdentity(change.sequence);
      const options: SequenceFieldChange[] = [];
      for (const field of change.changes) {
        switch (field.field) {
          case 'ownedBy':
            application.ownershipChanges.push({
              sequence: copySequenceIdentity(identity),
              ...(field.before === undefined ? {} : { before: copyOwner(field.before) }),
              ...(field.after === undefined ? {} : { after: copyOwner(field.after) }),
            });
            break;
          case 'dataType':
          case 'increment':
          case 'minValue':
          case 'maxValue':
          case 'start':
          case 'cache':
          case 'cycle':
            options.push(copyStepPayload(field));
            break;
          case 'owner':
            addOwnerStep(
              application,
              { kind: 'sequence', sequence: copySequenceIdentity(identity) },
              field.after,
            );
            break;
          case 'privileges':
            addPrivilegeSteps(
              application,
              { kind: 'sequence', sequence: copySequenceIdentity(identity) },
              field.before,
              field.after,
            );
            break;
          default:
            assertNever(field, 'sequence field');
        }
      }
      if (options.length > 0) {
        application.optionAlters.push({
          kind: 'alter-sequence',
          sequence: identity,
          fields: options,
        });
      }
      break;
    }
    case 'view-added': {
      application.viewCreates.push({ kind: 'create-view', view: copyView(change.view) });
      // CREATE MATERIALIZED VIEW never creates its indexes; each target index is its own
      // step, assembled after the view create rather than in the table index phase.
      for (const index of change.view.indexes ?? []) {
        application.viewIndexCreates.push(indexCreateStep(viewOwner(change.view), index));
      }
      break;
    }
    case 'view-removed': {
      application.viewDrops.push({
        kind: 'drop-view',
        view: copyViewIdentity(change.view),
        materialized: change.view.materialized,
      });
      break;
    }
    case 'view-changed': {
      // A plain view's definition or check-option change is an in-place replace: it keeps
      // grants, ownership, and dependent views. A materialized view cannot be replaced, and a
      // kind change is a different object, so both become a drop and a create — which leaves
      // the recreated matview unpopulated and discards its indexes and dependents (named
      // residual, ADR 0019). The same drop+create branch handles positive evidence that the
      // output columns were renamed, dropped, reordered, or retyped: PostgreSQL would refuse
      // the replace. Absent or unverifiable columns keep the replace (named residual).
      if (
        change.before.materialized === false &&
        change.after.materialized === false &&
        viewColumnIncompatibility(change.before.columns, change.after.columns).kind === 'compatible'
      ) {
        application.viewReplaces.push({ kind: 'replace-view', view: copyView(change.after) });
      } else {
        application.viewDrops.push({
          kind: 'drop-view',
          view: copyViewIdentity(change.before),
          materialized: change.before.materialized,
        });
        // The recreate owns every index: drop the baseline ones ahead of the view drop and
        // create every target one after the view create. The diff's per-index changes for this
        // identity are filtered out in `plan()` before this seam is called.
        for (const index of change.before.indexes ?? []) {
          application.viewIndexDrops.push(indexDropStep(viewOwner(change.before), index));
        }
        application.viewCreates.push({ kind: 'create-view', view: copyView(change.after) });
        for (const index of change.after.indexes ?? []) {
          application.viewIndexCreates.push(indexCreateStep(viewOwner(change.after), index));
        }
        pushRecreateComment(
          application,
          {
            kind: 'view',
            view: change.after,
            materialized: change.after.materialized,
          },
          change.after.comment,
        );
        // The drop+create loses every output-column comment; re-assert each commented target
        // column. The replace branch keeps them, so it re-asserts none.
        for (const column of change.after.columns ?? []) {
          pushRecreateComment(
            application,
            { kind: 'view-column', view: change.after, column: column.name },
            column.comment,
          );
        }
      }
      break;
    }
    case 'view-index-removed': {
      application.viewIndexDrops.push(indexDropStep(copyIndexOwner(change.owner), change.index));
      break;
    }
    case 'view-index-added': {
      application.viewIndexCreates.push(
        indexCreateStep(copyIndexOwner(change.owner), change.index),
      );
      break;
    }
    case 'view-index-changed': {
      application.viewIndexDrops.push(indexDropStep(copyIndexOwner(change.owner), change.before));
      application.viewIndexCreates.push(
        indexCreateStep(copyIndexOwner(change.owner), change.after),
      );
      break;
    }
    case 'extension-added': {
      application.extensionCreates.push({
        kind: 'create-extension',
        extension: copyStepPayload(change.extension),
      });
      break;
    }
    case 'extension-removed': {
      application.extensionDrops.push({
        kind: 'drop-extension',
        extension: copyExtensionIdentity(change.extension),
      });
      break;
    }
    case 'extension-changed': {
      const fields: ExtensionFieldChange[] = [];
      for (const field of change.changes) {
        if (field.field === 'schema') {
          fields.push(copyStepPayload(field));
        } else {
          // A one-member union's object type does not reduce to `never` in the else branch;
          // the cast keeps the runtime detector real without narrowing the guard's contract
          // for the multi-member unions elsewhere.
          assertNever(field as never, 'extension field');
        }
      }
      if (fields.length > 0) {
        application.extensionAlters.push({
          kind: 'alter-extension',
          extension: copyExtensionIdentity(change.extension),
          fields,
        });
      }
      break;
    }
    case 'routine-added': {
      const reference = routineReference(change.routine);
      application.routineCreates.push({
        kind: 'create-routine',
        routine: copyRoutine(change.routine),
      });
      addOwnerStep(application, { kind: 'routine', routine: reference }, change.routine.owner);
      addRoutinePrivilegeSteps(application, reference, undefined, change.routine.privileges);
      break;
    }
    case 'routine-removed': {
      application.routineDrops.push({
        kind: 'drop-routine',
        routine: routineReference(change.routine),
      });
      break;
    }
    case 'routine-changed': {
      const reference = routineReference(change.after);
      const structural = change.changes.filter(
        (field) => field.field !== 'owner' && field.field !== 'privileges',
      );
      if (structural.length > 0) {
        // CREATE OR REPLACE cannot change a routine's kind, return type, or parameter shape.
        // Refuse before any step exists rather than render SQL PostgreSQL rejects.
        const refused = routineReplaceRefusal(change.before, change.after);
        if (refused.length > 0) throw new RoutineReplaceError(reference, refused);
        application.routineCreates.push({
          kind: 'create-routine',
          routine: copyRoutine(change.after),
          replace: true,
        });
      }
      for (const field of change.changes) {
        if (field.field === 'owner') {
          addOwnerStep(application, { kind: 'routine', routine: reference }, field.after);
        } else if (field.field === 'privileges') {
          addRoutinePrivilegeSteps(application, reference, field.before, field.after);
        }
      }
      break;
    }
    case 'trigger-added': {
      application.triggerRuleCreates.push({
        kind: 'create-trigger',
        trigger: copyTrigger(change.trigger),
      });
      break;
    }
    case 'trigger-removed': {
      application.triggerRuleDrops.push({
        kind: 'drop-trigger',
        trigger: copyProgrammableIdentity(change.trigger),
      });
      break;
    }
    case 'trigger-changed': {
      // PostgreSQL's CREATE OR REPLACE TRIGGER exists only on 14+ and not for every form; a
      // drop plus create is version-independent. The plan guard keeps the pair together.
      application.triggerRuleDrops.push({
        kind: 'drop-trigger',
        trigger: copyProgrammableIdentity(change.trigger),
      });
      application.triggerRuleCreates.push({
        kind: 'create-trigger',
        trigger: copyTrigger(change.after),
      });
      pushRecreateComment(
        application,
        { kind: 'trigger', trigger: copyProgrammableIdentity(change.after) },
        change.after.comment,
      );
      break;
    }
    case 'rule-added': {
      application.triggerRuleCreates.push({ kind: 'create-rule', rule: copyRule(change.rule) });
      break;
    }
    case 'rule-removed': {
      application.triggerRuleDrops.push({
        kind: 'drop-rule',
        rule: copyProgrammableIdentity(change.rule),
      });
      break;
    }
    case 'rule-changed': {
      // Same identity by construction: CREATE OR REPLACE RULE keeps the rule's comment.
      application.triggerRuleCreates.push({
        kind: 'create-rule',
        rule: copyRule(change.after),
        replace: true,
      });
      break;
    }
    case 'default-privileges-changed': {
      application.defaultPrivilegeSteps.push(...defaultPrivilegeSteps(change.before, change.after));
      break;
    }
    case 'comment-changed': {
      application.comments.push(commentStep(change.target, change.after));
      break;
    }
    default:
      assertNever(change, 'change kind');
  }
}

/** A copy of one output column, independent of the diff's change. */
function copyViewColumn(column: ViewOutputColumn): ViewOutputColumn {
  return {
    name: column.name,
    type: column.type,
    ...(column.comment === undefined ? {} : { comment: column.comment }),
  };
}

/** A copy of `view`, independent of the diff's change, including its indexes and columns. */
function copyView(view: View): View {
  return {
    ...view,
    ...(view.columns === undefined ? {} : { columns: view.columns.map(copyViewColumn) }),
    ...(view.dependsOn === undefined ? {} : { dependsOn: view.dependsOn.map(copyViewDependency) }),
    ...(view.indexes === undefined ? {} : { indexes: view.indexes.map(copyIndex) }),
  };
}

/** A copy of a view identity, independent of the diff's change. */
function copyViewIdentity(identity: ViewIdentity): ViewIdentity {
  return { schema: identity.schema, name: identity.name };
}

/** A copy of an extension identity, independent of the diff's change. */
function copyExtensionIdentity(identity: ExtensionIdentity): ExtensionIdentity {
  return { name: identity.name };
}

/** A changed sequence's ownership, held until the plan knows which owners it removes. */
export interface SequenceOwnershipChange {
  readonly sequence: SequenceIdentity;
  readonly before?: SequenceOwner;
  readonly after?: SequenceOwner;
}

/** A removed sequence, held until the plan knows whether its owner's drop cascades it. */
export interface RemovedSequence {
  readonly identity: SequenceIdentity;
  readonly ownedBy?: SequenceOwner;
}

/** A removed table, held with its canonical payload while table phase 5 orders the drops. */
export interface RemovedTable {
  readonly identity: TableIdentity;
  readonly table: Table;
}

/**
 * Table phase 5: orders the removed tables' drops so a table is dropped only once no remaining
 * removed table references it, breaking reference cycles with explicit drop-foreign-key
 * steps aimed at the table about to be dropped. Returns the drops in execution order and the
 * cycle-breaking steps in discovery order.
 */
function orderTableDrops(removed: readonly RemovedTable[]): { drops: Step[]; breaks: Step[] } {
  const drops: Step[] = [];
  const breaks: Step[] = [];
  const remaining = [...removed];

  while (remaining.length > 0) {
    let next = smallestReady(remaining);
    if (next === undefined) {
      next = smallestIdentity(remaining);
      for (const other of byIdentity(remaining)) {
        if (other === next) continue;
        for (const foreignKey of other.table.foreignKeys) {
          if (!sameIdentity(foreignKey.referencedTable, next.identity)) continue;
          breaks.push({
            kind: 'drop-foreign-key',
            table: copyIdentity(other.identity),
            foreignKey: copyForeignKey(foreignKey),
          });
        }
      }
    }
    remaining.splice(remaining.indexOf(next), 1);
    drops.push({ kind: 'drop-table', table: copyIdentity(next.identity) });
  }

  return { drops, breaks };
}

/** A copy of `remaining` sorted by identity, leaving the caller's array untouched. */
function byIdentity(remaining: readonly RemovedTable[]): RemovedTable[] {
  return [...remaining].sort((left, right) => compareIdentities(left.identity, right.identity));
}

/** The ready remaining table with the smallest identity, or `undefined` when none is ready. */
function smallestReady(remaining: readonly RemovedTable[]): RemovedTable | undefined {
  let ready: RemovedTable | undefined;
  for (const candidate of remaining) {
    if (isReferenced(candidate, remaining)) continue;
    if (ready === undefined || compareIdentities(candidate.identity, ready.identity) < 0) {
      ready = candidate;
    }
  }
  return ready;
}

/** The remaining table with the smallest identity; the caller guarantees a non-empty list. */
function smallestIdentity(remaining: readonly RemovedTable[]): RemovedTable {
  let smallest = remaining[0]!;
  for (const candidate of remaining) {
    if (compareIdentities(candidate.identity, smallest.identity) < 0) smallest = candidate;
  }
  return smallest;
}

/** Whether any other remaining table holds a foreign key referencing `candidate`. */
function isReferenced(candidate: RemovedTable, remaining: readonly RemovedTable[]): boolean {
  return remaining.some(
    (table) => table !== candidate && referencesIdentity(table.table, candidate.identity),
  );
}

/** Whether `table` holds a foreign key referencing `identity`. */
function referencesIdentity(table: Table, identity: TableIdentity): boolean {
  return table.foreignKeys.some((foreignKey) => sameIdentity(foreignKey.referencedTable, identity));
}

/** Whether both identities name the same table. */
function sameIdentity(left: TableIdentity, right: TableIdentity): boolean {
  return left.schema === right.schema && left.name === right.name;
}

function compareIdentities(left: TableIdentity, right: TableIdentity): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** A copy of `identity`, independent of the caller's model. */
function copyIdentity(identity: TableIdentity): TableIdentity {
  return { schema: identity.schema, name: identity.name };
}

/** One refusal step per marker on `table`, each carrying the marker verbatim. */
function refusalSteps(table: Table): Step[] {
  return (table.unsupportedForms ?? []).map((form) => ({
    kind: 'refuse-unsupported-form',
    identity: copyIdentity(table),
    form: form.form,
    detail: form.detail,
    position: copyStepPayload(form.position),
  }));
}

/**
 * One refusal step per unsupported form on every target routine, trigger, and rule, in the
 * target's canonical array order (routines, then triggers, then rules). The identity keeps the
 * family's own minimal spelling: a routine by schema and name, a trigger or rule by target
 * table and name.
 */
function programmableRefusalSteps(target: Model): Step[] {
  const steps: Step[] = [];
  for (const routine of target.routines ?? []) {
    for (const form of routine.unsupportedForms ?? []) {
      steps.push({
        kind: 'refuse-unsupported-form',
        identity: { kind: 'routine', routine: { schema: routine.schema, name: routine.name } },
        form: form.form,
        detail: form.detail,
        position: copyStepPayload(form.position),
      });
    }
  }
  for (const trigger of target.triggers ?? []) {
    for (const form of trigger.unsupportedForms ?? []) {
      steps.push({
        kind: 'refuse-unsupported-form',
        identity: {
          kind: 'trigger',
          trigger: { table: copyIdentity(trigger.table), name: trigger.name },
        },
        form: form.form,
        detail: form.detail,
        position: copyStepPayload(form.position),
      });
    }
  }
  for (const rule of target.rules ?? []) {
    for (const form of rule.unsupportedForms ?? []) {
      steps.push({
        kind: 'refuse-unsupported-form',
        identity: { kind: 'rule', rule: { table: copyIdentity(rule.table), name: rule.name } },
        form: form.form,
        detail: form.detail,
        position: copyStepPayload(form.position),
      });
    }
  }
  return steps;
}

/** The attachment step for a table whose target states a parent and bound. */
function attachStep(table: TableIdentity, membership: NonNullable<Table['partitionOf']>): Step {
  return {
    kind: 'attach-partition',
    table: copyIdentity(table),
    parent: copyIdentity(membership.parent),
    bound: copyStepPayload(membership.bound),
  };
}

/** A copy of `column`, independent of the caller's model, nested descriptors included. */
function copyColumn(column: Column): Column {
  return {
    ...column,
    ...(column.generated === undefined ? {} : { generated: { ...column.generated } }),
    ...(column.identity === undefined ? {} : { identity: copyColumnIdentity(column.identity) }),
  };
}

/** A copy of `primaryKey`, independent of the caller's model. */
function copyPrimaryKey(primaryKey: PrimaryKey): PrimaryKey {
  return { ...primaryKey, columns: [...primaryKey.columns] };
}

/** A copy of `foreignKey`, independent of the caller's model. */
function copyForeignKey(foreignKey: ForeignKey): ForeignKey {
  return {
    ...foreignKey,
    columns: [...foreignKey.columns],
    referencedTable: copyIdentity(foreignKey.referencedTable),
    referencedColumns: [...foreignKey.referencedColumns],
  };
}

/** A copy of `uniqueConstraint`, independent of the caller's model. */
function copyUniqueConstraint(uniqueConstraint: UniqueConstraint): UniqueConstraint {
  return { ...uniqueConstraint, columns: [...uniqueConstraint.columns] };
}

/**
 * A deep copy of a step-embedded payload, independent of the diff's `Change`. `structuredClone`
 * preserves the payload's shape — undefined-valued keys and key order included — and throws
 * loudly on a non-cloneable value (payloads are plain data). Every payload that reaches a step
 * through a whole-object copy goes through here, so a future nested field cannot alias the
 * diff's change.
 */
function copyStepPayload<T>(value: T): T {
  return structuredClone(value);
}

/** A copy of `checkConstraint`, independent of the caller's model. */
function copyCheckConstraint(checkConstraint: CheckConstraint): CheckConstraint {
  return copyStepPayload(checkConstraint);
}

/** A copy of `exclusionConstraint`, independent of the caller's model. */
function copyExclusionConstraint(exclusionConstraint: ExclusionConstraint): ExclusionConstraint {
  return copyStepPayload(exclusionConstraint);
}

/** A copy of `index`, independent of the caller's model. */
function copyIndex(index: Index): Index {
  return copyStepPayload(index);
}

/** The reference a step or comment needs to name `routine` without its structure. */
function routineReference(routine: Routine): RoutineReference {
  return {
    schema: routine.schema,
    name: routine.name,
    args: [...routine.args],
    kind: routine.kind,
  };
}

/** A copy of a routine reference, independent of the caller's change. */
function copyRoutineReference(reference: RoutineReference): RoutineReference {
  return {
    schema: reference.schema,
    name: reference.name,
    args: [...reference.args],
    kind: reference.kind,
  };
}

/** The identity key of a routine: schema, name, and canonical argument types. */
function routineIdentityKey(routine: RoutineReference): string {
  return JSON.stringify([routine.schema, routine.name, routine.args]);
}

/** The identity key of a table-targeted trigger or rule: target table, then name. */
function programmableIdentityKey(identity: ProgrammableObjectIdentity): string {
  return JSON.stringify([identity.table.schema, identity.table.name, identity.name]);
}

/** A copy of one routine argument, independent of the caller's change. */
function copyRoutineArgument(argument: RoutineArgument): RoutineArgument {
  return {
    mode: argument.mode,
    ...(argument.name === undefined ? {} : { name: argument.name }),
    type: argument.type,
    ...(argument.default === undefined ? {} : { default: argument.default }),
  };
}

/** A copy of `routine`, independent of the caller's change: every nested value is fresh. */
function copyRoutine(routine: Routine): Routine {
  return {
    ...routine,
    args: [...routine.args],
    ...(routine.parameters === undefined
      ? {}
      : { parameters: routine.parameters.map(copyRoutineArgument) }),
    ...(routine.set === undefined ? {} : { set: { ...routine.set } }),
    ...(routine.privileges === undefined
      ? {}
      : { privileges: canonicalRoutinePrivileges(routine.privileges) }),
    ...(routine.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: routine.unsupportedForms.map((form) => ({
            ...form,
            position: { ...form.position },
          })),
        }),
  };
}

/** A copy of a trigger or rule identity, independent of the caller's change. */
function copyProgrammableIdentity(
  identity: ProgrammableObjectIdentity,
): ProgrammableObjectIdentity {
  return { table: copyIdentity(identity.table), name: identity.name };
}

/** A copy of `trigger`, independent of the caller's change. */
function copyTrigger(trigger: Trigger): Trigger {
  return {
    ...trigger,
    table: copyIdentity(trigger.table),
    events: [...trigger.events],
    function: copyIdentity(trigger.function),
    ...(trigger.columns === undefined ? {} : { columns: [...trigger.columns] }),
    ...(trigger.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: trigger.unsupportedForms.map((form) => ({
            ...form,
            position: { ...form.position },
          })),
        }),
  };
}

/** A copy of `rule`, independent of the caller's change. */
function copyRule(rule: Rule): Rule {
  return {
    ...rule,
    table: copyIdentity(rule.table),
    ...(rule.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: rule.unsupportedForms.map((form) => ({
            ...form,
            position: { ...form.position },
          })),
        }),
  };
}

/**
 * The fields of a same-identity routine change that `CREATE OR REPLACE` cannot apply, in the
 * diff's fixed order: a changed routine kind, a changed return type, or a parameter shape change
 * (an `OUT`/`TABLE` change, an input-argument rename, an input-mode change, or a removed input
 * default). Empty when the replace is legal; PostgreSQL refuses each of these with
 * "cannot change ..." errors.
 */
function routineReplaceRefusal(before: Routine, after: Routine): RoutineFieldChange['field'][] {
  const fields: RoutineFieldChange['field'][] = [];
  if (before.kind !== after.kind) fields.push('kind');
  if (before.returnType !== after.returnType) fields.push('returnType');
  if (!sameReplaceableParameters(before.parameters ?? [], after.parameters ?? [])) {
    fields.push('parameters');
  }
  return fields;
}

/**
 * Why `CREATE OR REPLACE` cannot carry a routine's parameter change, or `undefined` when it
 * can. One rule, shared with the importer: PostgreSQL refuses a different OUT/TABLE shape, a
 * changed OUT name when more than one OUT parameter forms the row type, a changed input
 * count or mode, renaming a named input argument, and removing an existing input default.
 */
export type RoutineParameterReplaceBlocker =
  'out-shape' | 'out-name' | 'input-shape' | 'input-rename' | 'default-removed';

/** The first reason `CREATE OR REPLACE` cannot carry the parameter change, if any. */
export function routineParameterReplaceBlocker(
  before: readonly RoutineArgument[],
  after: readonly RoutineArgument[],
): RoutineParameterReplaceBlocker | undefined {
  const outputs = (parameters: readonly RoutineArgument[]): RoutineArgument[] =>
    parameters.filter((argument) => argument.mode === 'out' || argument.mode === 'table');
  const beforeOutputs = outputs(before);
  const afterOutputs = outputs(after);
  if (beforeOutputs.length !== afterOutputs.length) return 'out-shape';
  for (let index = 0; index < beforeOutputs.length; index += 1) {
    const argument = beforeOutputs[index]!;
    if (
      argument.mode !== afterOutputs[index]!.mode ||
      argument.type !== afterOutputs[index]!.type
    ) {
      return 'out-shape';
    }
  }
  // One OUT parameter's name is not part of the return type; several form a row type.
  if (
    beforeOutputs.length > 1 &&
    beforeOutputs.some((argument, index) => argument.name !== afterOutputs[index]!.name)
  ) {
    return 'out-name';
  }
  const inputs = (parameters: readonly RoutineArgument[]): RoutineArgument[] =>
    parameters.filter((argument) => argument.mode !== 'out' && argument.mode !== 'table');
  const beforeInputs = inputs(before);
  const afterInputs = inputs(after);
  if (beforeInputs.length !== afterInputs.length) return 'input-shape';
  for (let index = 0; index < beforeInputs.length; index += 1) {
    const argument = beforeInputs[index]!;
    const other = afterInputs[index]!;
    if (argument.mode !== other.mode) return 'input-shape';
    if (argument.name !== undefined && argument.name !== other.name) return 'input-rename';
    if (argument.default !== undefined && other.default === undefined) return 'default-removed';
  }
  return undefined;
}

/** Whether `CREATE OR REPLACE` can carry the parameter change from `before` to `after`. */
function sameReplaceableParameters(
  before: readonly RoutineArgument[],
  after: readonly RoutineArgument[],
): boolean {
  return routineParameterReplaceBlocker(before, after) === undefined;
}

/** An independent owner payload for a table-owned index step. */
function tableOwner(table: TableIdentity): IndexOwner {
  return { kind: 'table', table: copyIdentity(table) };
}

/** An independent owner payload for a materialized-view-owned index step. */
function viewOwner(view: ViewIdentity): IndexOwner {
  return { kind: 'materialized-view', view: copyViewIdentity(view) };
}

/** An independent copy of an index change's owner discriminant. */
function copyIndexOwner(owner: IndexOwner): IndexOwner {
  return owner.kind === 'table' ? tableOwner(owner.table) : viewOwner(owner.view);
}

/** The create step for `index`: concurrent exactly when the index states `concurrently`. */
function indexCreateStep(owner: IndexOwner, index: Index): Step {
  return {
    kind: index.concurrently === true ? 'create-index-concurrently' : 'create-index',
    owner,
    index: copyIndex(index),
  };
}

/** The drop step for `index`: concurrent exactly when the index states `concurrently`. */
function indexDropStep(owner: IndexOwner, index: Index): Step {
  return {
    kind: index.concurrently === true ? 'drop-index-concurrently' : 'drop-index',
    owner,
    index: copyIndex(index),
  };
}

/** A writable view of a model payload, for the one place a copy is stripped. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * The `comment` step for `target`: the target is copied without any carried node's `comment`,
 * and `text` — absent for a removal — is the single source of the rendered value.
 */
function commentStep(target: CommentTarget, text: string | undefined): Step {
  return {
    kind: 'comment',
    target: copyCommentTarget(target),
    ...(text === undefined ? {} : { text }),
  };
}

/**
 * Re-asserts `comment` after a recreate, when the target node states one: the drop half took the
 * old comment away. A target the diff also reports as `comment-changed` is deduped by the
 * terminal phase, and both steps carry the target node's text, so one step survives.
 */
function pushRecreateComment(
  application: ChangeApplication,
  target: CommentTarget,
  comment: string | undefined,
): void {
  if (comment === undefined) return;
  application.comments.push(commentStep(target, comment));
}

/**
 * A deep copy of `target` with every carried node stripped of its `comment`: a step's `text` is
 * the single source of the rendered value, so a stale node field can never diverge from it.
 */
function copyCommentTarget(target: CommentTarget): CommentTarget {
  switch (target.kind) {
    case 'table':
      return { kind: 'table', table: copyIdentity(target.table) };
    case 'column':
      return { kind: 'column', table: copyIdentity(target.table), column: target.column };
    case 'identity-sequence':
      return {
        kind: 'identity-sequence',
        table: copyIdentity(target.table),
        column: target.column,
        ...(target.sequenceName === undefined
          ? {}
          : { sequenceName: copySequenceIdentity(target.sequenceName) }),
      };
    case 'not-null': {
      const column: Mutable<Column> = copyColumn(target.column);
      delete column.comment;
      delete column.notNullComment;
      return { kind: 'not-null', table: copyIdentity(target.table), column };
    }
    case 'sequence':
      return { kind: 'sequence', sequence: copySequenceIdentity(target.sequence) };
    case 'view':
      return {
        kind: 'view',
        view: copyViewIdentity(target.view),
        materialized: target.materialized,
      };
    case 'view-column':
      return { kind: 'view-column', view: copyViewIdentity(target.view), column: target.column };
    case 'extension':
      return { kind: 'extension', extension: copyExtensionIdentity(target.extension) };
    case 'routine':
      return { kind: 'routine', routine: copyRoutineReference(target.routine) };
    case 'trigger':
      return { kind: 'trigger', trigger: copyProgrammableIdentity(target.trigger) };
    case 'rule':
      return { kind: 'rule', rule: copyProgrammableIdentity(target.rule) };
    case 'index': {
      const index: Mutable<Index> = copyIndex(target.index);
      delete index.comment;
      return { kind: 'index', table: copyIdentity(target.table), index };
    }
    case 'primary-key': {
      const primaryKey: Mutable<PrimaryKey> = copyPrimaryKey(target.primaryKey);
      delete primaryKey.comment;
      return { kind: 'primary-key', table: copyIdentity(target.table), primaryKey };
    }
    case 'unique-constraint': {
      const uniqueConstraint: Mutable<UniqueConstraint> = copyUniqueConstraint(
        target.uniqueConstraint,
      );
      delete uniqueConstraint.comment;
      return { kind: 'unique-constraint', table: copyIdentity(target.table), uniqueConstraint };
    }
    case 'check-constraint': {
      const checkConstraint: Mutable<CheckConstraint> = copyCheckConstraint(target.checkConstraint);
      delete checkConstraint.comment;
      return { kind: 'check-constraint', table: copyIdentity(target.table), checkConstraint };
    }
    case 'foreign-key': {
      const foreignKey: Mutable<ForeignKey> = copyForeignKey(target.foreignKey);
      delete foreignKey.comment;
      return { kind: 'foreign-key', table: copyIdentity(target.table), foreignKey };
    }
    case 'exclusion-constraint': {
      const exclusionConstraint: Mutable<ExclusionConstraint> = copyExclusionConstraint(
        target.exclusionConstraint,
      );
      delete exclusionConstraint.comment;
      return {
        kind: 'exclusion-constraint',
        table: copyIdentity(target.table),
        exclusionConstraint,
      };
    }
  }
}

/**
 * The identity key of a comment target: the relation identity — a schema-qualified relation or
 * the name-only extension, whose empty schema slot sorts it before every qualified relation —
 * the target kind, then the member's name or identity — a column's name, a constraint's columns
 * or expression, a foreign key's referencing columns and referenced table, or an index's name
 * (an unnamed index by its structure). It deliberately ignores `comment` and every other text
 * value, so the diff's change and a recreate re-assertion for the same target agree on one key.
 * Targets that share the model's identity share a key, and the terminal phase keeps the first
 * step: a recreated node's re-assertion and the diff's change carry the same target text, while
 * two structurally identical unnamed nodes are one server object the model cannot distinguish,
 * so one step is the only coherent assertion.
 */
function commentTargetKey(target: CommentTarget): string {
  switch (target.kind) {
    case 'table':
      return JSON.stringify([target.table.schema, target.table.name, 'table', '']);
    case 'column':
      return JSON.stringify([target.table.schema, target.table.name, 'column', target.column]);
    case 'identity-sequence':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'identity-sequence',
        target.column,
      ]);
    case 'not-null':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'not-null',
        target.column.name,
      ]);
    case 'sequence':
      return JSON.stringify([target.sequence.schema, target.sequence.name, 'sequence', '']);
    case 'view':
      return JSON.stringify([target.view.schema, target.view.name, 'view', '']);
    case 'view-column':
      return JSON.stringify([target.view.schema, target.view.name, 'view-column', target.column]);
    case 'extension':
      return JSON.stringify(['', target.extension.name, 'extension', '']);
    case 'routine':
      return JSON.stringify([
        target.routine.schema,
        target.routine.name,
        'routine',
        target.routine.args,
      ]);
    case 'trigger':
      return JSON.stringify([
        target.trigger.table.schema,
        target.trigger.table.name,
        'trigger',
        target.trigger.name,
      ]);
    case 'rule':
      return JSON.stringify([
        target.rule.table.schema,
        target.rule.table.name,
        'rule',
        target.rule.name,
      ]);
    case 'index':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'index',
        target.index.name ?? [null, target.index.unique, target.index.columns],
      ]);
    case 'primary-key':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'primary-key',
        target.primaryKey.columns,
      ]);
    case 'unique-constraint':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'unique-constraint',
        target.uniqueConstraint.columns,
      ]);
    case 'check-constraint':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'check-constraint',
        target.checkConstraint.expression,
      ]);
    case 'foreign-key':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'foreign-key',
        [
          target.foreignKey.columns,
          target.foreignKey.referencedTable.schema,
          target.foreignKey.referencedTable.name,
        ],
      ]);
    case 'exclusion-constraint':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'exclusion-constraint',
        target.exclusionConstraint.elements,
      ]);
  }
}

/**
 * The terminal comment phase: the bucket sorted by target identity, one step per target. A
 * target appears twice only when the diff also emitted a change for a node a structural change
 * recreates; both steps carry the target node's text, so keeping the first is sound.
 */
function commentPhase(steps: readonly Step[]): Step[] {
  const comments = steps.filter(
    (step): step is Extract<Step, { kind: 'comment' }> => step.kind === 'comment',
  );
  comments.sort((left, right) =>
    compareStrings(commentTargetKey(left.target), commentTargetKey(right.target)),
  );
  const seen = new Set<string>();
  const kept: Step[] = [];
  for (const step of comments) {
    const key = commentTargetKey(step.target);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(step);
  }
  return kept;
}

/** A copy of one column field change, independent of the diff's payload. */
function copyFieldChange(field: ColumnFieldChange): ColumnFieldChange {
  return copyStepPayload(field);
}

/** A copy of one identity field change, independent of the diff's payload. */
function copyIdentityFieldChange(field: IdentityFieldChange): IdentityFieldChange {
  return copyStepPayload(field);
}

/** A copy of a column's identity descriptor, independent of the caller's model. */
function copyColumnIdentity(identity: Identity): Identity {
  return {
    ...identity,
    ...(identity.sequenceName === undefined
      ? {}
      : {
          sequenceName: {
            schema: identity.sequenceName.schema,
            name: identity.sequenceName.name,
          },
        }),
  };
}

/** A copy of `identity`, independent of the caller's model. */
function copySequenceIdentity(identity: SequenceIdentity): SequenceIdentity {
  return { schema: identity.schema, name: identity.name };
}

/** A copy of `owner`, independent of the caller's model. */
function copyOwner(owner: SequenceOwner): SequenceOwner {
  return { table: copyIdentity(owner.table), column: owner.column };
}

/** A copy of `sequence`, independent of the caller's model, without its owner. */
function copySequenceWithoutOwner(sequence: Sequence): Sequence {
  return {
    schema: sequence.schema,
    name: sequence.name,
    dataType: sequence.dataType,
    increment: sequence.increment,
    minValue: sequence.minValue,
    maxValue: sequence.maxValue,
    start: sequence.start,
    cache: sequence.cache,
    cycle: sequence.cycle,
    ...(sequence.owner === undefined ? {} : { owner: sequence.owner }),
    ...(sequence.privileges === undefined
      ? {}
      : { privileges: canonicalGrants(sequence.privileges) }),
    ...(sequence.comment === undefined ? {} : { comment: sequence.comment }),
  };
}

/** An independent copy of a policy payload. */
function copyPolicy(policy: Policy): Policy {
  return { ...policy, roles: [...policy.roles] };
}

/** A copy of `table`, independent of the caller's model. */
function copyTable(table: Table): Table {
  return {
    ...copyTableForCreate(table),
    foreignKeys: table.foreignKeys.map(copyForeignKey),
    uniqueConstraints: table.uniqueConstraints.map(copyUniqueConstraint),
    checkConstraints: table.checkConstraints.map(copyCheckConstraint),
    ...(table.exclusionConstraints === undefined
      ? {}
      : { exclusionConstraints: table.exclusionConstraints.map(copyExclusionConstraint) }),
    indexes: table.indexes.map(copyIndex),
  };
}

/**
 * A copy of `table` for a create-table step: columns, primary key, partitioning, membership,
 * detach carrier, and refused-form markers as they are, and empty foreign keys, unique
 * constraints, check constraints, exclusion constraints, and indexes, each of which attaches with
 * its own step. The markers must survive even when the table is otherwise unchanged: they are the
 * only evidence a renderer has that the source form was refused rather than modeled.
 */
function copyTableForCreate(table: Table): Table {
  const rowLevelSecurity = canonicalRowLevelSecurity(table.rowLevelSecurity);
  return {
    schema: table.schema,
    name: table.name,
    columns: table.columns.map(copyColumn),
    ...(table.primaryKey === undefined ? {} : { primaryKey: copyPrimaryKey(table.primaryKey) }),
    policies: canonicalPolicies(table.policies),
    ...(rowLevelSecurity === undefined ? {} : { rowLevelSecurity }),
    ...(table.persistence === undefined ? {} : { persistence: table.persistence }),
    ...(table.storageParameters === undefined
      ? {}
      : { storageParameters: { ...table.storageParameters } }),
    ...(table.partition === undefined
      ? {}
      : { partition: { strategy: table.partition.strategy, key: [...table.partition.key] } }),
    ...(table.partitionOf === undefined ? {} : { partitionOf: copyStepPayload(table.partitionOf) }),
    ...(table.partitionDetach === undefined
      ? {}
      : { partitionDetach: copyStepPayload(table.partitionDetach) }),
    ...(table.unsupportedForms === undefined
      ? {}
      : { unsupportedForms: copyStepPayload(table.unsupportedForms) }),
    ...(table.owner === undefined ? {} : { owner: table.owner }),
    ...(table.privileges === undefined ? {} : { privileges: canonicalGrants(table.privileges) }),
    ...(table.comment === undefined ? {} : { comment: table.comment }),
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    indexes: [],
  };
}

/**
 * The foreign-key steps synthesized for the primary-key drops: for every drop, the baseline
 * foreign keys on surviving tables that resolve to the dropped key's columns and that the
 * target still carries unchanged are set aside with a phase-1 drop and restored with a
 * phase-18 add. Returns the drops and adds in matching discovery order: primary-key drops in
 * diff order, dependents per drop in owning-table identity order and canonical foreign-key
 * order.
 */
function dependentForeignKeySteps(
  baseline: Model,
  target: Model,
  primaryKeyDrops: readonly Step[],
): { drops: Step[]; adds: Step[] } {
  const drops: Step[] = [];
  const adds: Step[] = [];
  const targetTables = new Map(target.tables.map((table) => [keyOf(table), table]));
  const owners = [...baseline.tables].sort(compareIdentities);

  for (const step of primaryKeyDrops) {
    if (step.kind !== 'drop-primary-key') continue;
    const dropped = new Set(step.primaryKey.columns);

    for (const owner of owners) {
      const targetOwner = targetTables.get(keyOf(owner));
      if (targetOwner === undefined) continue; // Removed tables are gone before table phase 6.

      const baselineCounts = countForeignKeys(owner.foreignKeys);
      const targetCounts = countForeignKeys(targetOwner.foreignKeys);
      const handled = new Set<string>();

      for (const foreignKey of sortForeignKeys(owner.foreignKeys)) {
        if (!sameIdentity(foreignKey.referencedTable, step.table)) continue;
        const resolved =
          foreignKey.referencedColumns.length > 0
            ? foreignKey.referencedColumns
            : step.primaryKey.columns;
        if (!sameColumnSet(resolved, dropped)) continue;

        const key = foreignKeyKey(foreignKey);
        if (handled.has(key)) continue;
        handled.add(key);

        // The diff cancels structurally identical pairs first: what both sides still hold is
        // exactly what survives unchanged, and what only the baseline holds is the diff's.
        const count = Math.min(baselineCounts.get(key) ?? 0, targetCounts.get(key) ?? 0);
        if (count === 0) continue;
        const restored = targetOwner.foreignKeys.find(
          (candidate) => foreignKeyKey(candidate) === key,
        );
        if (restored === undefined) continue;
        for (let occurrence = 0; occurrence < count; occurrence += 1) {
          drops.push({
            kind: 'drop-foreign-key',
            table: copyIdentity(owner),
            foreignKey: copyForeignKey(foreignKey),
          });
          adds.push({
            kind: 'add-foreign-key',
            table: copyIdentity(owner),
            foreignKey: copyForeignKey(restored),
          });
        }
      }
    }
  }

  return { drops, adds };
}

/** The map key of a table identity; JSON keeps any characters unambiguous. */
function keyOf(identity: TableIdentity): string {
  return JSON.stringify([identity.schema, identity.name]);
}

/** The map key of a table and column pair; JSON and a NUL keep any characters unambiguous. */
function columnKey(table: TableIdentity, column: string): string {
  return `${keyOf(table)}\u0000${column}`;
}

/** A structural key for a foreign key, comparing every field including absent ones. */
function foreignKeyKey(foreignKey: ForeignKey): string {
  return JSON.stringify([
    foreignKey.name ?? null,
    foreignKey.columns,
    foreignKey.referencedTable.schema,
    foreignKey.referencedTable.name,
    foreignKey.referencedColumns,
    foreignKey.onUpdate ?? null,
    foreignKey.onDelete ?? null,
    foreignKey.enforcement ?? null,
    foreignKey.deferrable ?? null,
    foreignKey.initiallyDeferred ?? null,
  ]);
}

/** How many times each structural foreign-key key occurs in `foreignKeys`. */
function countForeignKeys(foreignKeys: readonly ForeignKey[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const foreignKey of foreignKeys) {
    const key = foreignKeyKey(foreignKey);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** A copy of `foreignKeys` in the model's canonical order, leaving the caller's array alone. */
function sortForeignKeys(foreignKeys: readonly ForeignKey[]): ForeignKey[] {
  return [...foreignKeys].sort(compareForeignKeys);
}

/** The model's documented foreign-key order, extended to break remaining ties totally. */
function compareForeignKeys(left: ForeignKey, right: ForeignKey): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    compareStrings(left.referencedTable.schema, right.referencedTable.schema) ||
    compareStrings(left.referencedTable.name, right.referencedTable.name) ||
    compareOptionalStrings(left.name, right.name) ||
    compareStringArrays(left.referencedColumns, right.referencedColumns) ||
    compareOptionalStrings(left.onUpdate, right.onUpdate) ||
    compareOptionalStrings(left.onDelete, right.onDelete)
  );
}

/** Whether `values` and `expected` hold exactly the same strings. */
function sameColumnSet(values: readonly string[], expected: ReadonlySet<string>): boolean {
  return values.length === expected.size && values.every((value) => expected.has(value));
}

function compareStringArrays(left: readonly string[], right: readonly string[]): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const comparison = compareStrings(left[index]!, right[index]!);
    if (comparison !== 0) return comparison;
  }
  return left.length - right.length;
}

/** Orders optional strings by presence first — absent before present — then by value. */
function compareOptionalStrings(left: string | undefined, right: string | undefined): number {
  if (left === undefined) return right === undefined ? 0 : -1;
  if (right === undefined) return 1;
  return compareStrings(left, right);
}
